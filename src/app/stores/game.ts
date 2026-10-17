/**
 * 游戏 Store：加载/开始游戏，提交行动，生成叙事（离线本地叙事；配置 AI 时尝试 AI 叙事），
 * 抽取记忆、自动快照，落地 AI 提议事件（auto/conditional 自动进管道，confirm 入库待玩家确认），
 * 并把权威状态映射为只读响应式视图供 UI 使用。
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { GameRuntime, ActionRejectedError } from "@/modules/engine/turn-pipeline";
import { buildProposalId, verifyProposalEvent, verifyProposalEvents } from "@/modules/engine/proposal-verifier";
import { mainTimelineId } from "@/db/repositories/timelines-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { deepClone } from "@/db/clone";
import { uuid } from "@/db/uuid";
import { memoryService } from "@/modules/memory/memory-service";
import { attachSnapshotPolicy } from "@/modules/save/snapshot-manager";
import { buildNarrativeEntry } from "@/modules/narrative/local-narrator";
import { runNarrativeHooks } from "@/modules/narrative/narrative-hooks";
import { aiService } from "@/modules/ai/ai-service";
import { suggestionToAction, sanitizeFavorDelta } from "@/modules/ai/output-validator";
import type { ValidatedProposal } from "@/modules/ai/output-validator";
import { buildGreetings } from "@/modules/relations/greetings";
import { useTutorialStore } from "@/app/stores/tutorial";
import { useToast } from "@/app/composables/useToast";
import type { AIStoryResponse, AiConfig, CharacterState, GameAction, GameEvent, LocationRuntime, NarrativeEntry, ProposedEvent, QuestState, TurnId, WorldDefinition } from "@/types";
import type { AiProposalRecord } from "@/types/save";

export interface ActionResult {
  ok: boolean;
  narration?: string;
  error?: string;
  events?: string[];
}

export const useGameStore = defineStore("game", () => {
  const worldId = ref<string | null>(null);
  const timelineId = ref<string | null>(null);
  const world = ref<WorldDefinition | null>(null);
  const player = ref<CharacterState | null>(null);
  const characters = ref<CharacterState[]>([]);
  const quests = ref<QuestState[]>([]);
  const locations = ref<LocationRuntime[]>([]);
  const entries = ref<NarrativeEntry[]>([]);
  const worldTime = ref(0);
  const turnCount = ref(0);
  const lastEventSeq = ref(0);
  const revision = ref(0);
  const loading = ref(false);
  const generating = ref(false);
  const error = ref<string | null>(null);
  const aiEnabled = ref(false);
  const lastAction = ref<{ type: string; parameters: Record<string, unknown>; targetIds: string[] } | null>(null);
  const lastError = ref<string | null>(null);
  const ready = ref(false);
  const endingId = ref<string | null>(null);
  /** 待确认的 AI 提议（confirm 级；工作流状态，不进 GameState） */
  const proposals = ref<AiProposalRecord[]>([]);

  let runtime: GameRuntime | null = null;
  let aiConfig: AiConfig | null = null;
  let abortController: AbortController | null = null;
  let lastEvents: GameEvent[] = [];

  const isReady = computed(() => ready.value && player.value !== null);
  const playerLocation = computed(() =>
    world.value?.locations.find((l) => l.id === player.value?.locationId) ?? null,
  );
  const npcsHere = computed(() =>
    characters.value.filter((c) => c.kind === "npc" && c.locationId === player.value?.locationId && c.alive),
  );
  const reachableLocations = computed(() => {
    if (!world.value || !player.value) return [];
    const from = player.value.locationId;
    return world.value.connections
      .filter((c) => c.fromId === from || (c.bidirectional && c.toId === from))
      .map((c) => (c.fromId === from ? c.toId : c.fromId))
      .map((id) => world.value!.locations.find((l) => l.id === id))
      .filter((l): l is WorldDefinition["locations"][number] => !!l);
  });
  const activeQuests = computed(() => quests.value.filter((q) => q.status === "active"));
  const availableQuests = computed(() =>
    quests.value.filter((q) => q.status === "available"),
  );
  /** 已触发的结局定义（未触发为 null） */
  const currentEnding = computed(
    () => world.value?.endings.find((e) => e.id === endingId.value) ?? null,
  );

  function applySnapshot(): void {
    if (!runtime) return;
    const state = runtime.getState();
    worldTime.value = state.worldTime;
    turnCount.value = state.turnCount;
    lastEventSeq.value = state.lastEventSeq;
    endingId.value = state.currentEndingId ?? null;
    characters.value = [...state.characters.values()].map((c) => deepClone(c));
    player.value = characters.value.find((c) => c.kind === "player") ?? null;
    quests.value = [...state.quests.values()].map((q) => deepClone(q));
    locations.value = [...state.locationRuntime.values()].map((l) => deepClone(l));
    revision.value += 1;
  }

  let turnSeq = 0;

  /**
   * 单调递增的回合 ID。
   * 失效用「回合失效」：markStaleBeforeTurn 按 turnId 字典序判定回合先后（aiProposalsRepository 已定稿），
   * 随机 uuid 无序会让「下一回合标 stale」变成掷硬币，故玩家行动的 turnId 带时间戳前缀保证后发更大。
   */
  function nextTurnId(): TurnId {
    turnSeq += 1;
    return `turn-${String(Date.now()).padStart(15, "0")}-${String(turnSeq).padStart(6, "0")}` as TurnId;
  }

  /** 刷新待确认提议列表（confirm 级 pending） */
  async function refreshProposals(): Promise<void> {
    if (!timelineId.value) {
      proposals.value = [];
      return;
    }
    proposals.value = await aiProposalsRepository.pendingByTimeline(timelineId.value);
  }

  /**
   * AI 提议落地（AI 叙事成功后调用；重试叙事后按 turnId 整体替换 pending 卡片）：
   * - auto + conditional：light/full 分级复核后整批进管道（批次幂等键 `ai-prop-${turnId}`，
   *   重试叙事后再次落地 = duplicate no-op）；复核逐条剔除、不阻断批；
   * - confirm：入库待玩家确认（AiProposalRecord，不进 GameState）；
   * - restricted：拒绝（仅记原因）。
   * 失败隔离：落地失败只丢 AI 提议批次（整批丢弃），玩家回合与叙事绝不回滚。
   */
  async function landProposals(turnId: TurnId, validated: ValidatedProposal): Promise<void> {
    if (!runtime || !worldId.value || !timelineId.value) return;
    const toast = useToast();

    // 1) auto/conditional：复核后自动进管道
    const landable = validated.decisions.filter((d) => d.decision.allowed).map((d) => d.event);
    if (landable.length > 0) {
      const check = verifyProposalEvents(landable, runtime.getState());
      for (const r of check.rejected) {
        console.warn(`[lappland] AI 提议被复核剔除（${r.event.type}）：${r.reason}`);
      }
      if (check.accepted.length > 0) {
        try {
          const result = await runtime.submitProposals({
            actionId: `ai-prop-${turnId}` as GameAction["id"],
            turnId,
            events: check.accepted,
          });
          if (!result.duplicate) applySnapshot();
        } catch (e) {
          // schema / 归约抛错 → 整批丢弃（草稿销毁、内存状态与事件日志不变），保留本地叙事
          console.warn("[lappland] AI 提议落地失败，已忽略：", e);
          toast.show("AI 提议落地失败，已忽略", "warning");
        }
      }
    }

    // 2) confirm：入库存 pending 卡片（幂等键 = 提议内容哈希，重试叙事后重建同一张卡）
    const records: AiProposalRecord[] = [];
    for (const d of validated.decisions) {
      if (d.decision.tier !== "confirm") continue;
      const index = d.index ?? validated.decisions.indexOf(d);
      records.push({
        id: await buildProposalId(turnId, index, d.event),
        worldId: worldId.value,
        timelineId: timelineId.value,
        turnId,
        batchActionId: `ai-prop-${turnId}` as GameAction["id"],
        index,
        event: d.event,
        tier: "confirm",
        confirmPrompt: d.decision.confirmPrompt ?? `AI 提议了重大事件：${d.event.type}（${d.event.reason}）`,
        status: "pending",
        createdAt: Date.now(),
      });
    }
    // 3) restricted 与校验拒绝：仅记原因（不入库、不落地）
    for (const d of validated.decisions) {
      if (d.decision.tier === "restricted") {
        console.warn(`[lappland] AI 提议被拒（restricted）：${d.event.type}——${d.decision.reason}`);
      }
    }
    for (const r of validated.rejected) {
      console.warn(`[lappland] AI 提议未通过输出校验（${r.event.type}）：${r.reason}`);
    }

    // replacePendingForTurn 按 turnId 整体替换 pending 卡片（已决保留）；空数组时显式清空该回合 pending
    if (records.length > 0) {
      await aiProposalsRepository.replacePendingForTurn(records);
    } else {
      const staleIds = (await aiProposalsRepository.byTurn(turnId))
        .filter((p) => p.status === "pending")
        .map((p) => p.id);
      if (staleIds.length > 0) await aiProposalsRepository.deleteMany(staleIds);
    }
    await refreshProposals();
  }

  /**
   * favorDelta 转译落地：AI 对话好感度变化（`AIStoryResponse.favorDelta`）→
   * `FAVORABILITY_CHANGED` 提议事件批 → 回合管道（subjectId = NPC，targetId = 玩家）。
   *
   * - 轻校验：`sanitizeFavorDelta` 逐条剔除不合格项（不存在/非 NPC/非有限 delta），
   *   同角色累加并截断到 ±MAX_RELATION_DELTA，reason 截断到 200 字；
   * - 幂等键 `fav-${turnId}`：重试叙事后重复落地是 duplicate no-op；
   * - `submitProposals` **不推进 turnCount**（已保证），不做其它状态写入。
   *
   * 失败隔离（硬约束）：落地失败只 console.warn / warning toast（由调用方 try/catch 兜底），
   * 绝不回滚玩家回合与叙事。
   */
  async function landFavorDelta(turnId: TurnId, favorDelta: NonNullable<AIStoryResponse["favorDelta"]>): Promise<void> {
    if (!runtime || !player.value) return;
    const playerId = player.value.id;
    const items = sanitizeFavorDelta({ favorDelta }, runtime.getState());
    if (items.length === 0) return;
    const events: ProposedEvent[] = items.map((f) => ({
      type: "FAVORABILITY_CHANGED",
      actorId: f.characterId,
      targetIds: [playerId],
      // 方向契约：subjectId = NPC（好感持有者），targetId = 玩家（好感指向）
      payload: { subjectId: f.characterId, targetId: playerId, delta: f.delta, reason: f.reason },
      reason: f.reason,
      importance: "A",
    }));
    await runtime.submitProposals({
      actionId: `fav-${turnId}` as GameAction["id"],
      turnId,
      events,
    });
    // 落地成功后刷新 UI 快照（让好感度变化立即可见）
    applySnapshot();
  }

  /**
   * 确认执行 AI 提议（confirm 级单条落地，幂等键 `ai-confirm-${id}`）：
   * 落地前以**落地时刻的权威状态**重跑 full 复核（AI 响应时的状态可能已过期），
   * 不通过 → status="stale" + warning toast；通过 → submitProposals 落地（重复确认 = duplicate no-op），
   * status="landed" 入库、移出 pending、applySnapshot、新建一条本地叙事条目 + success toast。
   */
  async function confirmProposal(id: string): Promise<ActionResult> {
    if (!runtime || !worldId.value || !timelineId.value) return { ok: false, error: "游戏尚未就绪" };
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
      return { ok: false, error: check.reason };
    }

    try {
      const result = await runtime.submitProposals({
        actionId: `ai-confirm-${id}` as GameAction["id"],
        turnId: record.turnId,
        events: [record.event],
      });
      await aiProposalsRepository.put({ ...record, status: "landed", resolvedAt: Date.now() });
      applySnapshot();
      if (!result.duplicate) {
        // 落地结果单独成条本地叙事（与玩家回合并列，不覆盖原叙事）
        const entry = buildNarrativeEntry(worldId.value, timelineId.value, record.turnId, result.events, runtime.getState());
        await narrativeHistoryRepository.put(entry);
        entries.value = [...entries.value, entry];
      }
      await refreshProposals();
      toast.showSuccess("AI 提议已执行");
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      // schema / 归约抛错 → 整批（单条）丢弃：内存状态与事件日志不变，叙事条目不受影响
      console.warn("[lappland] AI 提议落地失败，已忽略：", e);
      toast.show("AI 提议落地失败，已忽略", "warning");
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

  async function ensureGame(id: string): Promise<void> {
    if (runtime && worldId.value === id) return;
    loading.value = true;
    ready.value = false;
    error.value = null;
    try {
      const definition = await worldsRepository.get(id);
      if (!definition) throw new Error(`世界不存在：${id}`);
      world.value = definition;
      worldId.value = id;
      const tl = mainTimelineId(id);
      timelineId.value = tl;

      let loaded = await GameRuntime.load(id, tl);
      if (!loaded) {
        loaded = await GameRuntime.startNewGame(definition, {
          name: "旅者",
          startLocationId: definition.locations.find((l) => l.discoveredByDefault)?.id ?? definition.locations[0]?.id,
          startingGold: 100,
        });
      }
      runtime = loaded;

      // 记忆索引 + 提交后抽取 + 自动快照
      memoryService.index.clear();
      await memoryService.load(id, tl);
      runtime.onAfterCommit(async (events) => {
        await memoryService.onEventsCommitted(id, tl, events, runtime!.getStateReader());
      });
      attachSnapshotPolicy(runtime);

      aiConfig = (await aiConfigsRepository.listForWorld(id))[0] ?? null;
      aiEnabled.value = !!aiConfig;

      entries.value = (await narrativeHistoryRepository.byTimeline(tl)).sort((a, b) => a.seq - b.seq);
      // 开场旁白注入：全新时间线尚无任何叙事条目时，把世界的 openingNarration 作为第一条落库。
      // seq 取 -1 保证排最前（buildNarrativeEntry 的 seq = max(事件 seq, lastEventSeq)，
      // 理论上可能取到 0，故用 -1 避免并列）；entries 恒按 seq 升序。
      // 幂等：刷新后 byTimeline 会恢复出非空条目，不会重复注入。
      if (entries.value.length === 0 && definition.intro?.openingNarration) {
        const opening: NarrativeEntry = {
          id: uuid(),
          worldId: id,
          timelineId: tl,
          turnId: "opening",
          seq: -1,
          sceneTitle: definition.intro.openingTitle,
          narration: definition.intro.openingNarration,
          dialogue: [],
          eventIds: [],
          createdAt: Date.now(),
        };
        await narrativeHistoryRepository.put(opening);
        entries.value = [opening];
      }
      applySnapshot();
      // 待确认提议（confirm 级 pending；工作流状态独立于 GameState，刷新后恢复卡片）
      await refreshProposals();
      // 教程进度载入（本地偏好，不进存档）：老存档（turnCount > 0）无记录时自动视为已跳过
      useTutorialStore().load(id, definition.intro?.tutorialSteps ?? [], turnCount.value);
      ready.value = true;
    } catch (e) {
      error.value = (e as Error).message || (e as Error).name || String(e);
    } finally {
      loading.value = false;
    }
  }

  async function generateNarration(events: GameEvent[], turnId: string): Promise<NarrativeEntry> {
    const state = runtime!.getState();
    const entry = buildNarrativeEntry(worldId.value!, timelineId.value!, turnId, events, state);
    // AI 提议（AI 叙事成功后才落地；网络/解析失败 = 保留本地叙事、无提议可落地）
    let validated: ValidatedProposal | null = null;
    // favorDelta（AI 对话好感度变化；轻校验后转译成 FAVORABILITY_CHANGED 落地，见 landFavorDelta）
    let favorDelta: AIStoryResponse["favorDelta"];
    // 可选 AI 叙事（配置存在时覆盖本地草稿；失败则保留本地叙事）
    if (aiConfig && lastAction.value) {
      try {
        abortController = new AbortController();
        generating.value = true;
        const action: GameAction = {
          id: uuid(),
          turnId,
          type: lastAction.value.type,
          actorId: player.value?.id ?? "",
          targetIds: lastAction.value.targetIds,
          parameters: lastAction.value.parameters,
          source: "player",
          createdAt: Date.now(),
          rulesetVersion: state.rulesetVersion,
        };
        // 插件叙事钩子（扩展点 narrativeHook）：生成前补充提示词 → 生成后修订草稿 → 重复时提示
        const hookPayload = {
          worldId: worldId.value!,
          timelineId: timelineId.value!,
          turnId,
          action: { type: action.type, actorId: action.actorId, parameters: action.parameters },
        };
        const beforeHook = await runNarrativeHooks("before_generate", hookPayload);
        const result = await aiService.generate({
          state,
          action,
          config: aiConfig,
          signal: abortController.signal,
          promptAddendum: beforeHook.promptAddendum,
          onDelta: (delta) => {
            entry.narration += delta;
            revision.value += 1;
          },
        });
        if (result.response?.narration) entry.narration = result.response.narration;
        if (result.response?.dialogue) entry.dialogue = result.response.dialogue;
        favorDelta = result.response?.favorDelta;
        if (result.quality) entry.qualityScore = result.quality;
        // 生成后钩子：仅修订未提交草稿（钩子异常已由注册表隔离，不影响主流程）
        const afterHook = await runNarrativeHooks("after_generate", { ...hookPayload, narrationDraft: entry.narration });
        if (afterHook.narration) entry.narration = afterHook.narration;
        if (result.qualityRetries > 0) {
          await runNarrativeHooks("on_repetition", {
            ...hookPayload,
            repetitionReport: { qualityRetries: result.qualityRetries },
          });
        }
        // AI 建议的下一步选项：随条目持久化（最多 4 条），供 GameView「推荐行动」合并展示；
        // 仅 UI 建议、不是已发生事实，不产生任何事件。经 suggestionToAction 规范化为可执行三元组。
        if (result.response?.suggestedChoices?.length) {
          entry.suggestedChoices = result.response.suggestedChoices.slice(0, 4).map((c) => {
            const a = suggestionToAction(c, player.value?.id ?? "");
            return { id: c.id, text: c.text, actionType: a.type, parameters: a.parameters, targetIds: a.targetIds };
          });
        }
        validated = result.validated;
      } catch (e) {
        if ((e as Error).name !== "AbortError") console.warn("[lappland] AI 叙事失败，使用本地叙事：", e);
      } finally {
        generating.value = false;
        abortController = null;
      }
    }
    // NPC 主动打招呼注入：本次事件含 PLAYER_MOVED 时，按最后一个 PLAYER_MOVED 的目的地生成招呼，
    // 并进 entry.dialogue 最前面（AI 对白之前）。离线（无 AI）与 AI 覆盖之后都从这里走，
    // 保证最终 entry.dialogue = [...招呼, ...AI/本地对白]。
    // 幂等：随叙事条目持久化，恢复时由 narrativeHistoryRepository.byTimeline 还原，不会重复注入。
    const lastMove = [...events].reverse().find((e) => e.type === "PLAYER_MOVED");
    const arriveAt = lastMove ? String(lastMove.payload.toLocationId ?? "") : "";
    if (arriveAt) {
      const greetings = buildGreetings(state, arriveAt, 3);
      if (greetings.length > 0) entry.dialogue = [...greetings, ...(entry.dialogue ?? [])];
    }
    await narrativeHistoryRepository.put(entry);
    entries.value = [...entries.value, entry];
    // favorDelta 落地在叙事条目落库之后：落地失败只丢好感度批次，玩家回合与叙事绝不回滚
    if (favorDelta && favorDelta.length > 0) {
      try {
        await landFavorDelta(turnId as TurnId, favorDelta);
      } catch (e) {
        console.warn("[lappland] 好感度落地失败，已忽略：", e);
        useToast().show("好感度落地失败，已忽略", "warning");
      }
    }
    // AI 提议落地在叙事条目落库之后：落地失败只丢提议批次，玩家叙事绝不回滚
    if (validated) {
      try {
        await landProposals(turnId as TurnId, validated);
      } catch (e) {
        console.warn("[lappland] AI 提议落地失败，已忽略：", e);
        useToast().show("AI 提议落地失败，已忽略", "warning");
      }
    }
    return entry;
  }

  async function submitAction(type: string, parameters: Record<string, unknown> = {}, targetIds: string[] = []): Promise<ActionResult> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    lastError.value = null;
    lastAction.value = { type, parameters, targetIds };
    // 新玩家回合：turnId 单调递增（回合失效判定依赖字典序，见 nextTurnId）
    const turnId = nextTurnId();
    try {
      const result = await runtime.submit({ type, actorId: player.value.id, targetIds, parameters, turnId });
      lastEvents = result.events;
      applySnapshot();
      // 教程自动推进：完整 GameEvent[] 是模块内私有的 lastEvents，只能在 store 内部挂钩；
      // 同一批事件可一次吞掉多步（含 objectiveCompleted 类步骤，quests 传最新快照）
      useTutorialStore().onCommitted(worldId.value!, lastEvents, quests.value, world.value?.intro?.tutorialSteps ?? []);
      // 回合失效：玩家进入新回合后，遗留的待确认提议一律标 stale
      //（AI 提议是对当时状态的断言，状态前进后落地违反连续性）
      await aiProposalsRepository.markStaleBeforeTurn(timelineId.value!, turnId);
      await refreshProposals();
      await generateNarration(result.events, result.events[0]?.turnId ?? turnId);
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = e instanceof ActionRejectedError ? e.message : (e as Error).message;
      lastError.value = message;
      return { ok: false, error: message };
    }
  }

  async function retryNarration(): Promise<void> {
    if (!entries.value.length || !lastAction.value || !runtime) return;
    const last = entries.value[entries.value.length - 1];
    entries.value = entries.value.slice(0, -1);
    await narrativeHistoryRepository.delete(last.id);
    await generateNarration(lastEvents, last.turnId);
    applySnapshot();
  }

  function stopGeneration(): void {
    abortController?.abort(new DOMException("用户中止", "AbortError"));
  }

  function reset(): void {
    runtime = null;
    aiConfig = null;
    ready.value = false;
    worldId.value = null;
    timelineId.value = null;
    world.value = null;
    player.value = null;
    characters.value = [];
    quests.value = [];
    locations.value = [];
    entries.value = [];
    proposals.value = [];
    endingId.value = null;
    revision.value += 1;
  }

  return {
    worldId,
    timelineId,
    world,
    player,
    characters,
    quests,
    locations,
    entries,
    worldTime,
    turnCount,
    lastEventSeq,
    revision,
    loading,
    generating,
    error,
    lastError,
    aiEnabled,
    isReady,
    playerLocation,
    npcsHere,
    reachableLocations,
    activeQuests,
    availableQuests,
    currentEnding,
    proposals,
    ensureGame,
    submitAction,
    confirmProposal,
    rejectProposal,
    rejectAllProposals,
    refreshProposals,
    retryNarration,
    stopGeneration,
    reset,
    getRuntime: () => runtime,
  };
});
