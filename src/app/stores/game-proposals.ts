import { ref, type Ref, type ComputedRef } from "vue";
import type { GameEvent, GameAction, NarrativeEntry, ProposedEvent, TurnId } from "@/types";
import type { AiProposalRecord } from "@/types/save";
import type { ValidatedProposal } from "@/modules/ai/output-validator";
import type { AgentBudget } from "@/modules/ai/agent-runtime";
import type { RuntimeFailureIssue } from "@/modules/memory/error-correction-service";
import type { GameRuntime } from "@/modules/engine/turn-pipeline";
import { buildProposalId, verifyProposalEvent, verifyProposalEvents } from "@/modules/engine/proposal-verifier";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { buildNarrativeEntry } from "@/modules/narrative/local-narrator";
import { useToast } from "@/app/composables/useToast";

export interface ActionResult {
  ok: boolean;
  narration?: string;
  error?: string;
  events?: string[];
}

export interface GameProposalsContext {
  worldId: Ref<string | null>;
  timelineId: Ref<string | null>;
  getRuntime: () => GameRuntime | null;
  inCombat: ComputedRef<boolean>;
  applySnapshot: () => void;
  entries: Ref<NarrativeEntry[]>;
  correctRuntimeFailures: (
    turnId: string | undefined,
    issues: RuntimeFailureIssue[],
    budget?: AgentBudget,
    signal?: AbortSignal,
  ) => Promise<void>;
}

export function useGameProposals(ctx: GameProposalsContext) {
  /** 待确认的 AI 提议（confirm 级；工作流状态，不进 GameState） */
  const proposals = ref<AiProposalRecord[]>([]);

  /** 刷新待确认提议列表（confirm 级 pending） */
  async function refreshProposals(): Promise<void> {
    if (!ctx.timelineId.value) {
      proposals.value = [];
      return;
    }
    proposals.value = await aiProposalsRepository.pendingByTimeline(ctx.timelineId.value);
  }

  /** 回合失效：玩家进入新回合后，遗留的待确认提议一律标 stale */
  async function markStaleBeforeTurn(turnId: string): Promise<void> {
    if (!ctx.timelineId.value) return;
    await aiProposalsRepository.markStaleBeforeTurn(ctx.timelineId.value, turnId);
    await refreshProposals();
  }

  /**
   * 知识可达性检查（P2-7）：`NPC_LEARNED_FACT` 的 `sourceEventId` 必须指向**本时间线真实存在的事件**。
   * 归约器只做 `String()` 转换，伪造来源即可给任意 NPC 凭空注入知识；这里以事件日志为准逐条剔除。
   * 无此类事件时不做任何 IO。
   */
  async function filterUnreachableKnowledge(events: ProposedEvent[]): Promise<{ accepted: ProposedEvent[]; dropped: string[] }> {
    const knowledgeEvents = events.filter((e) => e.type === "NPC_LEARNED_FACT");
    if (knowledgeEvents.length === 0 || !ctx.timelineId.value) return { accepted: events, dropped: [] };
    const existing = new Set((await eventsRepository.byTimeline(ctx.timelineId.value)).map((e) => e.id));
    const dropped: string[] = [];
    const accepted = events.filter((event) => {
      if (event.type !== "NPC_LEARNED_FACT") return true;
      const sourceEventId = String(event.payload.sourceEventId ?? "");
      const factId = String(event.payload.factId ?? "");
      if (sourceEventId && existing.has(sourceEventId)) return true;
      dropped.push(`${factId}（sourceEventId=${sourceEventId || "(空)"} 在事件日志中不存在）`);
      return false;
    });
    return { accepted, dropped };
  }

  /**
   * AI 提议落地（AI 叙事成功后调用；重试叙事后按 turnId 整体替换 pending 卡片）：
   * - auto + conditional：light/full 分级复核后整批进管道（批次幂等键 `ai-prop-${turnId}`，
   *   重试叙事后再次落地 = duplicate no-op）；复核逐条剔除、不阻断批；
   * - confirm：入库待玩家确认（AiProposalRecord，不进 GameState）；
   * - restricted：拒绝（仅记原因）。
   * 失败隔离：落地失败只丢 AI 提议批次（整批丢弃），玩家回合与叙事绝不回滚。
   */
  async function landProposals(
    turnId: TurnId,
    validated: ValidatedProposal,
    failures: RuntimeFailureIssue[],
    prepared: { preparedId?: string; expectedSeq?: number } = {},
  ): Promise<GameEvent[]> {
    const runtime = ctx.getRuntime();
    if (!runtime || !ctx.worldId.value || !ctx.timelineId.value) throw new Error("游戏运行时已切换，草稿已取消");
    let committed: GameEvent[] = [];
    const landable = validated.decisions.filter((d) => d.decision.allowed).map((d) => d.event);
    if (landable.length) {
      const checked = prepared.preparedId ? { accepted: landable, rejected: [] } : verifyProposalEvents(landable, runtime.getState());
      const reachable = await filterUnreachableKnowledge(checked.accepted);
      if (checked.rejected.length || reachable.dropped.length) throw new Error("事件引用或知识来源失效，整批草稿已取消");
      const result = await runtime.submitProposals({ actionId: `ai-prop-${turnId}`, turnId, events: reachable.accepted, ...prepared });
      committed = result.events;
      if (!result.duplicate) ctx.applySnapshot();
    } else if (prepared.expectedSeq !== undefined && runtime.getState().lastEventSeq !== prepared.expectedSeq) {
      throw new Error("世界状态已变化，草稿已过期");
    }
    const records: AiProposalRecord[] = [];
    const batchActionId = `ai-prop-${turnId}`;
    for (const item of validated.decisions) {
      if (item.decision.tier !== "confirm") continue;
      const index = item.index ?? validated.decisions.indexOf(item);
      records.push({
        id: await buildProposalId(turnId, index, item.event),
        worldId: ctx.worldId.value,
        timelineId: ctx.timelineId.value,
        turnId,
        batchActionId,
        index,
        event: item.event,
        tier: "confirm",
        confirmPrompt: item.decision.confirmPrompt ?? `AI 提议：${item.event.type}（${item.event.reason}）`,
        status: "pending",
        createdAt: Date.now(),
      });
    }
    const previous = (await aiProposalsRepository.byTurn(turnId)).filter((p) => p.status === "pending" && p.batchActionId === batchActionId);
    if (previous.length) await aiProposalsRepository.deleteMany(previous.map((p) => p.id));
    if (records.length) await aiProposalsRepository.putMany(records);
    for (const rejection of validated.rejected) {
      // Confirm-tier candidates remain pending; they are not failed world facts.
      if (validated.decisions.some((d) => d.index === rejection.index && d.decision.tier === "confirm")) continue;
      failures.push({ scope: "game", channel: "event-validation", summary: rejection.reason });
    }
    await refreshProposals();
    return committed;
  }

  async function confirmProposal(id: string): Promise<ActionResult> {
    const runtime = ctx.getRuntime();
    if (!runtime || !ctx.worldId.value || !ctx.timelineId.value) return { ok: false, error: "游戏尚未就绪" };
    if (ctx.inCombat.value) return { ok: false, error: "战斗结束后再确认剧情提议" };
    const toast = useToast();
    const record = await aiProposalsRepository.get(id);
    if (!record) return { ok: false, error: "提议不存在" };
    // 幂等：重复点确认 = duplicate no-op（语义：同回合以首次落地为准）
    if (record.status === "landed") return { ok: true };
    if (record.status !== "pending") return { ok: false, error: "提议已失效，无法确认" };

    const check = verifyProposalEvent(record.event, runtime.getState());
    if (!check.ok) {
      await aiProposalsRepository.put({ ...record, status: "stale", resolvedAt: Date.now() });
      await refreshProposals();
      toast.show(`提议已失效：${check.reason}`, "warning");
      await ctx.correctRuntimeFailures(record.turnId, [{ scope: "game", channel: "event-validation", summary: check.reason }]);
      return { ok: false, error: check.reason };
    }

    try {
      const result = await runtime.submitProposals({
        actionId: `ai-confirm-${id}` as GameAction["id"],
        turnId: record.turnId,
        events: [check.patchedEvent ?? record.event],
      });
      await aiProposalsRepository.put({ ...record, status: "landed", resolvedAt: Date.now() });
      ctx.applySnapshot();
      if (!result.duplicate) {
        // 落地结果单独成条本地叙事（与玩家回合并列，不覆盖原叙事）
        const entry = buildNarrativeEntry(ctx.worldId.value, ctx.timelineId.value, record.turnId, result.events, runtime.getState());
        await narrativeHistoryRepository.put(entry);
        ctx.entries.value = [...ctx.entries.value, entry];
      }
      await refreshProposals();
      toast.showSuccess("AI 提议已执行");
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      // schema / 归约抛错 → 整批（单条）丢弃：内存状态与事件日志不变，叙事条目不受影响
      console.warn("[worldloom] AI 提议落地失败，已忽略：", e);
      toast.show("AI 提议落地失败，已忽略", "warning");
      await ctx.correctRuntimeFailures(record.turnId, [{ scope: "game", channel: "event-landing", summary: (e as Error).message }]);
      return { ok: false, error: (e as Error).message };
    }
  }

  /** 拒绝 AI 提议（confirm 级）：status="rejected" 入库 */
  async function rejectProposal(id: string): Promise<void> {
    const record = await aiProposalsRepository.get(id);
    if (record && record.status === "pending") {
      await aiProposalsRepository.put({ ...record, status: "rejected", resolvedAt: Date.now() });
    }
    await refreshProposals();
  }

  /** 分区级「全部拒绝」 */
  async function rejectAllProposals(): Promise<void> {
    const pending = proposals.value.filter((p) => p.status === "pending");
    if (pending.length > 0) {
      await aiProposalsRepository.putMany(
        pending.map((p) => ({ ...p, status: "rejected" as const, resolvedAt: Date.now() })),
      );
    }
    await refreshProposals();
  }

  return {
    proposals,
    refreshProposals,
    markStaleBeforeTurn,
    landProposals,
    confirmProposal,
    rejectProposal,
    rejectAllProposals,
  };
}

