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
  getRuntime: () => GameRuntime | null;
  submitting: Ref<boolean>;
  getSessionSignal: () => AbortSignal;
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
    const runtime = ctx.getRuntime();
    if (!runtime) {
      proposals.value = [];
      return;
    }
    const pending = await aiProposalsRepository.pendingByTimeline(runtime.timelineId);
    if (ctx.getRuntime() === runtime) proposals.value = pending;
  }

  /** 回合失效：玩家进入新回合后，遗留的待确认提议一律标 stale */
  async function markStaleBeforeTurn(turnId: string): Promise<void> {
    const runtime = ctx.getRuntime();
    if (!runtime) return;
    await aiProposalsRepository.markStaleBeforeTurn(runtime.timelineId, turnId, {
      fence: runtime.committedFence,
      signal: ctx.getSessionSignal(),
    });
    if (ctx.getRuntime() === runtime) await refreshProposals();
  }

  /**
   * 知识可达性检查（P2-7）：`NPC_LEARNED_FACT` 的 `sourceEventId` 必须指向**本时间线真实存在的事件**。
   * 归约器只做 `String()` 转换，伪造来源即可给任意 NPC 凭空注入知识；这里以事件日志为准逐条剔除。
   * 无此类事件时不做任何 IO。
   */
  async function filterUnreachableKnowledge(timelineId: string, events: ProposedEvent[]): Promise<{ accepted: ProposedEvent[]; dropped: string[] }> {
    const knowledgeEvents = events.filter((e) => e.type === "NPC_LEARNED_FACT");
    if (knowledgeEvents.length === 0) return { accepted: events, dropped: [] };
    const existing = new Set((await eventsRepository.byTimeline(timelineId)).map((e) => e.id));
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
    options: { preparedId?: string; expectedSeq?: number; signal?: AbortSignal } = {},
  ): Promise<GameEvent[]> {
    const runtime = ctx.getRuntime();
    if (!runtime) throw new Error("游戏运行时已切换，草稿已取消");
    const { signal, ...prepared } = options;
    const sessionSignal = ctx.getSessionSignal();
    let fence = runtime.committedFence;
    const requireCurrent = () => {
      signal?.throwIfAborted();
      if (ctx.getRuntime() !== runtime) throw new DOMException("游戏会话已切换", "AbortError");
    };
    requireCurrent();
    let committed: GameEvent[] = [];
    const landable = validated.decisions.filter((d) => d.decision.allowed).map((d) => d.event);
    if (landable.length) {
      const checked = prepared.preparedId ? { accepted: landable, rejected: [] } : verifyProposalEvents(landable, runtime.getState());
      const reachable = await filterUnreachableKnowledge(runtime.timelineId, checked.accepted);
      requireCurrent();
      if (checked.rejected.length || reachable.dropped.length) throw new Error("事件引用或知识来源失效，整批草稿已取消");
      const result = await runtime.submitProposals({ actionId: `ai-prop-${turnId}`, turnId, events: reachable.accepted, ...prepared });
      committed = result.events;
      fence = runtime.committedFence;
      if (!result.duplicate && ctx.getRuntime() === runtime) ctx.applySnapshot();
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
        worldId: runtime.worldId,
        timelineId: runtime.timelineId,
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
    try {
      if (records.length) {
        requireCurrent();
        await aiProposalsRepository.putMany(records, { fence, signal: signal ?? sessionSignal });
      }
      if (ctx.getRuntime() === runtime) await refreshProposals();
    } catch (error) {
      failures.push({ scope: "game", channel: "event-landing", summary: (error as Error).message });
    }
    for (const rejection of validated.rejected) {
      // Confirm-tier candidates remain pending; they are not failed world facts.
      if (validated.decisions.some((d) => d.index === rejection.index && d.decision.tier === "confirm")) continue;
      failures.push({ scope: "game", channel: "event-validation", summary: rejection.reason });
    }
    return committed;
  }

  async function confirmProposal(id: string): Promise<ActionResult> {
    const runtime = ctx.getRuntime();
    if (!runtime) return { ok: false, error: "游戏尚未就绪" };
    if (ctx.inCombat.value) return { ok: false, error: "战斗结束后再确认剧情提议" };
    if (ctx.submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    ctx.submitting.value = true;
    const current = () => ctx.getRuntime() === runtime;
    const signal = ctx.getSessionSignal();
    const toast = useToast();
    let turnId: TurnId | undefined;
    try {
      const record = await aiProposalsRepository.get(id);
      if (!current()) return { ok: false, error: "游戏会话已切换" };
      if (!record || record.worldId !== runtime.worldId || record.timelineId !== runtime.timelineId) {
        return { ok: false, error: "当前时间线没有这条提议" };
      }
      turnId = record.turnId;
      if (record.status === "landed") return { ok: true };
      if (record.status !== "pending") return { ok: false, error: "提议已失效，无法确认" };

      const state = runtime.getState();
      const check = verifyProposalEvent(record.event, state);
      if (!check.ok) {
        await aiProposalsRepository.put({ ...record, status: "stale", resolvedAt: Date.now() }, { fence: runtime.committedFence, signal });
        if (current()) {
          await refreshProposals();
          if (current()) {
            toast.show(`提议已失效：${check.reason}`, "warning");
            await ctx.correctRuntimeFailures(record.turnId, [{ scope: "game", channel: "event-validation", summary: check.reason }]);
          }
        }
        return { ok: false, error: check.reason };
      }

      const result = await runtime.submitProposals({
        actionId: `ai-confirm-${id}` as GameAction["id"],
        turnId: record.turnId,
        expectedSeq: state.lastEventSeq,
        events: [check.patchedEvent ?? record.event],
      });
      const success = { ok: true, events: result.events.map((event) => event.type) };
      if (!current()) return success;

      try {
        ctx.applySnapshot();
        const fence = runtime.committedFence;
        await aiProposalsRepository.put({ ...record, status: "landed", resolvedAt: Date.now() }, { fence, signal });
        if (!current()) return success;
        if (!result.duplicate) {
          // Confirmation adds its own entry and leaves the original turn available for narration retry.
          const entry = buildNarrativeEntry(runtime.worldId, runtime.timelineId, record.turnId, result.events, runtime.getState());
          await narrativeHistoryRepository.put(entry, { fence, signal });
          if (current()) ctx.entries.value = [...ctx.entries.value, entry];
        }
        if (current()) await refreshProposals();
        if (current()) toast.showSuccess("AI 提议已执行");
      } catch (error) {
        if (current()) toast.show(`AI 提议已执行，但记录更新失败：${(error as Error).message}`, "warning");
      }
      return success;
    } catch (error) {
      const message = (error as Error).message;
      if (current()) {
        console.warn("[worldloom] AI 提议落地失败：", error);
        toast.show("AI 提议落地失败，已忽略", "warning");
        await ctx.correctRuntimeFailures(turnId, [{ scope: "game", channel: "event-landing", summary: message }]);
      }
      return { ok: false, error: message };
    } finally {
      if (current()) ctx.submitting.value = false;
    }
  }

  async function rejectProposal(id: string): Promise<void> {
    const runtime = ctx.getRuntime();
    if (!runtime || ctx.submitting.value) return;
    const record = await aiProposalsRepository.get(id);
    if (ctx.getRuntime() !== runtime || ctx.submitting.value) return;
    if (record?.status === "pending" && record.worldId === runtime.worldId && record.timelineId === runtime.timelineId) {
      await aiProposalsRepository.put(
        { ...record, status: "rejected", resolvedAt: Date.now() },
        { fence: runtime.committedFence, signal: ctx.getSessionSignal() },
      );
    }
    if (ctx.getRuntime() === runtime) await refreshProposals();
  }

  async function rejectAllProposals(): Promise<void> {
    const runtime = ctx.getRuntime();
    if (!runtime || ctx.submitting.value) return;
    const pending = proposals.value.filter((p) => p.status === "pending" && p.timelineId === runtime.timelineId);
    if (pending.length > 0) {
      await aiProposalsRepository.putMany(
        pending.map((p) => ({ ...p, status: "rejected" as const, resolvedAt: Date.now() })),
        { fence: runtime.committedFence, signal: ctx.getSessionSignal() },
      );
    }
    if (ctx.getRuntime() === runtime) await refreshProposals();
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

