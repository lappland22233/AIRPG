/**
 * 游戏 Store：加载/开始游戏，提交行动，生成叙事（离线本地叙事；配置 AI 时尝试 AI 叙事），
 * 抽取记忆、自动快照，落地 AI 提议事件（auto/conditional 自动进管道，confirm 入库待玩家确认），
 * 并把权威状态映射为只读响应式视图供 UI 使用。
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { GameRuntime, ActionRejectedError } from "@/modules/engine/turn-pipeline";
import type { PromiseRecord } from "@/types";
import { mainTimelineId, roleplayTimelineId, timelinesRepository } from "@/db/repositories/timelines-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { applyGodOperation, type GodOperation } from "@/modules/god/god-director";
import { deepClone } from "@/db/clone";
import { TimelineConflictError } from "@/db/timeline-write-fence";
import { uuid } from "@/utils/uuid";
import { memoryService } from "@/modules/memory/memory-service";
import { manageMemoriesWithAi } from "@/modules/memory/ai-memory-manager";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";
import { clearTimelineContextCorrections, handleRuntimeFailures } from "@/modules/memory/error-correction-service";
import type { RuntimeFailureIssue } from "@/modules/memory/error-correction-service";
import { attachSnapshotPolicy } from "@/modules/save/snapshot-manager";
import { persistState } from "@/modules/save/timeline-manager";
import { fnv1a32Hex } from "@/utils/hash";
import { stableStringify } from "@/utils/stable-stringify";
import { AgentBudget } from "@/modules/ai/agent-runtime";

import { resolveAiConfigForWorld } from "@/modules/ai/ai-config-resolver";
import { generateRoleplay } from "@/modules/ai/roleplay-service";
import { MAX_ROLEPLAY_MESSAGE_LENGTH } from "@/config/engine-constants";
import { toAiError } from "@/modules/ai/error-classifier";
import { resolveApiKey } from "@/modules/ai/secure-config";
import { loadUsageReport, type UsageReport } from "@/modules/ai/usage-service";
import { useTutorialStore } from "@/app/stores/tutorial";
import { useToast } from "@/app/composables/useToast";
import { setActivePluginWorld } from "@/modules/plugin/plugin-storage";
import type { AiConfig, CharacterState, GameAction, ItemInstance, LocationRuntime, NarrativeEntry, QuestState, TurnId, WorldDefinition } from "@/types";
import type { LootDrop, ResolveLootInput } from "@/types/loot";
import { previewSkill } from "@/modules/engine/skill-engine";

import { useGameProposals, type ActionResult } from "./game-proposals";
import { useGameCombat } from "./game-combat";
import { useGameTrade } from "./game-trade";
import { useGameNarrative } from "./game-narrative";

export type { ActionResult };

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
  /** 行动结算中（P2-4）：UI 据此禁用行动按钮，重复提交被直接拒绝 */
  const submitting = ref(false);
  const error = ref<string | null>(null);
  const aiEnabled = ref(false);
  const lastAction = ref<{ type: string; parameters: Record<string, unknown>; targetIds: string[] } | null>(null);
  const lastError = ref<string | null>(null);
  const ready = ref(false);
  const isRoleplay = ref(false);
  const roleplayGenerating = ref(false);
  const endingId = ref<string | null>(null);
  /** 运行时由 AI 新增的地点 id（LOCATION_ADDED 归约产物；地图页据此标注「AI 生成」） */
  const dynamicLocationIds = ref<string[]>([]);
  /** 本世界 AI 用量（含各分支与世界生成；来源是持久化请求日志） */
  const usage = ref<UsageReport | null>(null);
  /** 队伍成员 id（由 COMPANION_RECRUITED / COMPANION_DISMISSED 归约写入权威状态） */
  const partyIds = ref<string[]>([]);
  /** 承诺（交易约定）：来自权威状态，任务页展示，可标记完成并领取约定报酬 */
  const promises = ref<PromiseRecord[]>([]);
  /** 已产生但尚未领取的战利品，随权威状态保存。 */
  const pendingLoot = ref<LootDrop[]>([]);
  /** 物品实例集合，供装备查询与背包追踪 */
  const itemInstances = ref<ItemInstance[]>([]);

  let runtime: GameRuntime | null = null;
  let aiConfig: AiConfig | null = null;
  let sessionController = new AbortController();
  let loadingSession: { worldId: string; timelineId: string; task: Promise<void> } | undefined;
  let roleplayController: AbortController | undefined;
  let roleplayCommit: Promise<NarrativeEntry> | undefined;
  const summaryTasks = new Set<string>();
  const memoryMaintenanceInFlight = new Set<string>();

  function getAdventureRuntime(): GameRuntime | null {
    return isRoleplay.value ? null : runtime;
  }

  async function correctRuntimeFailures(turnId: string | undefined, issues: RuntimeFailureIssue[], budget?: AgentBudget, signal?: AbortSignal): Promise<void> {
    const current = runtime;
    if (!current || issues.length === 0 || signal?.aborted) return;
    const sessionSignal = sessionController.signal;
    const fence = current.committedFence;
    const taskSignal = signal ? AbortSignal.any([signal, sessionSignal]) : sessionSignal;
    try {
      const currentWorld = await worldsRepository.get(current.worldId);
      if (taskSignal.aborted || runtime !== current) return;
      await handleRuntimeFailures({
        worldId: current.worldId,
        timelineId: current.timelineId,
        turnId: turnId as TurnId | undefined,
        mode: currentWorld?.memoryConfig.errorCorrectionMode ?? "reflection",
        config: aiConfig,
        budget, signal: taskSignal,
        fence,
        issues,
        state: current.getState(),
      });
    } catch (error) {
      console.warn("[worldloom] 纠错维护未完成：", (error as Error).message);
    }
  }

  const {
    combat,
    inCombat,
    combatActor,
    combatOrder,
    combatEnemies,
    startCombatAction,
    combatAct,
  } = useGameCombat({
    player,
    characters,
    submitting,
    lastAction,
    lastError,
    getRuntime: getAdventureRuntime,
    applySnapshot,
    generateNarration: (events, turnId, opts) => generateNarration(events, turnId, opts),
    correctRuntimeFailures,
  });

  const {
    proposals,
    refreshProposals,
    markStaleBeforeTurn,
    landProposals,
    confirmProposal,
    rejectProposal,
    rejectAllProposals,
  } = useGameProposals({
    getRuntime: getAdventureRuntime,
    submitting,
    getSessionSignal: () => sessionController.signal,
    inCombat,
    applySnapshot,
    entries,
    correctRuntimeFailures,
  });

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
    // 世界定义以运行时状态为准：AI 新增的地点（LOCATION_ADDED）会并入 state.world，
    // 地图/可达地点/目标指引都读 world，故每次提交后同步一次（世界文档本身保持作者原文）
    world.value = deepClone(state.world);
    dynamicLocationIds.value = state.dynamicLocations.map((l) => l.id);
    partyIds.value = [...state.party];
    combat.value = runtime.getCombat() ? deepClone(runtime.getCombat()!) : null;
    promises.value = state.promises.map((p) => deepClone(p));
    pendingLoot.value = [...state.pendingLoot.values()].map((drop) => deepClone(drop));
    itemInstances.value = [...state.itemInstances.values()].map((i) => deepClone(i));
    revision.value += 1;
  }

  const currentLocationLoot = computed(() => pendingLoot.value.filter((drop) =>
    drop.recipientId === player.value?.id && drop.locationId === player.value?.locationId,
  ));

  const playerSkills = computed(() => {
    // runtime 本身不是响应式对象；revision 在每次权威快照更新后推进。
    void revision.value;
    if (!runtime || !player.value) return [];
    return player.value.skills.flatMap((learned) => {
      const definition = world.value?.skills.find((skill) => skill.id === learned.skillId);
      if (!definition) return [];
      return [{ definition, learned, ...previewSkill(runtime!.getState(), player.value!.id, learned.skillId, combat.value ?? undefined) }];
    });
  });

  const equippedGear = computed(() => {
    void revision.value;
    if (!player.value) return [];
    const list: Array<{ slot: string; instanceId: string; itemId: string; name: string; description?: string }> = [];
    const instMap = new Map(itemInstances.value.map((i) => [i.id, i]));
    for (const [slot, instanceId] of Object.entries(player.value.equipment)) {
      if (!instanceId) continue;
      const inst = instMap.get(instanceId);
      const itemId = inst?.itemId ?? instanceId;
      const def = world.value?.items.find((i) => i.id === itemId);
      list.push({
        slot,
        instanceId,
        itemId,
        name: def?.name ?? itemId,
        description: def?.description,
      });
    }
    return list;
  });

  const learnableInitialSkills = computed(() => (world.value?.initialSkills ?? []).filter((entry) =>
    !player.value?.skills.some((learned) => learned.skillId === entry.skillId),
  ));

  function skillTargets(target: "self" | "ally" | "enemy" | "any"): CharacterState[] {
    if (!player.value) return [];
    if (target === "self") return [player.value];
    if (target === "enemy") return combatEnemies.value;
    if (target === "any") {
      const participants = combat.value?.status === "active" ? new Set(combat.value.participants.map((participant) => participant.characterId)) : undefined;
      return characters.value.filter((character) => character.alive && character.hp > 0 && character.actionState !== "incapacitated"
        && character.locationId === player.value!.locationId && (!participants || participants.has(character.id)));
    }
    const session = combat.value?.status === "active" ? combat.value : undefined;
    const actorSide = session?.participants.find((participant) => participant.characterId === player.value!.id)?.side;
    const allies = session && actorSide ? new Set(session.participants.filter((participant) => participant.side === actorSide).map((participant) => participant.characterId)) : undefined;
    return characters.value.filter((character) =>
      character.alive && character.hp > 0 && character.actionState !== "incapacitated"
      && character.locationId === player.value!.locationId
      && (allies ? allies.has(character.id) : character.id === player.value!.id || partyIds.value.includes(character.id)),
    );
  }

  /** 队伍成员（角色对象；按加入顺序） */
  const partyMembers = computed(() =>
    partyIds.value
      .map((id) => characters.value.find((c) => c.id === id))
      .filter((c): c is CharacterState => !!c),
  );

  /** 可招募对象：当前地点、存活、不在队伍中的 NPC */
  const recruitableNpcs = computed(() =>
    characters.value.filter(
      (c) => c.kind === "npc" && c.alive && c.locationId === player.value?.locationId && !partyIds.value.includes(c.id),
    ),
  );

  /** 可被召唤的队友：在队伍中、存活、且不在玩家身边 */
  const summonableMembers = computed(() =>
    partyMembers.value.filter((c) => c.alive && c.locationId !== player.value?.locationId),
  );

  const {
    negotiateTrade,
    acceptTradeDeal,
  } = useGameTrade({
    player,
    inCombat,
    submitting,
    lastError,
    getRuntime: getAdventureRuntime,
    getAiConfig: () => aiConfig,
    getSessionSignal: () => sessionController.signal,
    lastAction,
    applySnapshot,
    nextTurnId,
    generateNarration: (events, turnId) => generateNarration(events, turnId),
    correctRuntimeFailures,
  });

  /** 完成承诺（交易约定）：写 PROMISE_FULFILLED，并发放约定的报酬 */
  async function completePromise(promiseId: string): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    const promise = runtime?.getState().promises.find((p) => p.id === promiseId);
    if (!promise) return { ok: false, error: "承诺不存在" };
    if (promise.status !== "pending") return { ok: false, error: "该承诺已结束" };
    return { ok: false, error: "承诺需要达成约定条件后自动完成" };
  }

  /** 领取和整理奖励只更新本地事实，不消耗回合或触发 AI 叙事。 */
  async function resolveLoot(input: ResolveLootInput): Promise<ActionResult> {
    const current = runtime;
    if (!current || !ready.value || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (submitting.value || generating.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    lastError.value = null;
    try {
      const result = await current.resolveLoot(input);
      if (runtime === current) {
        applySnapshot();
        useToast().show(input.kind === "claim" ? "战利品已领取" : "已放弃剩余战利品", "success");
      }
      return { ok: true, events: result.events.map((event) => event.type) };
    } catch (error) {
      const message = (error as Error).message;
      if (runtime === current) lastError.value = message;
      return { ok: false, error: message };
    } finally {
      if (runtime === current) submitting.value = false;
    }
  }

  /**
   * 重新解析 AI 配置（无需刷新页面）。
   * 场景：玩家在「AI 设置」里新建/修改/删除配置后立刻回到游戏继续玩——
   * 修前 `ensureGame` 有 `worldId` 未变即早退的短路，配置在会话内永不生效。
   */
  async function refreshAiConfig(): Promise<void> {
    const current = runtime;
    if (!current) return;
    const config = await resolveAiConfigForWorld(current.worldId);
    if (runtime !== current) return;
    aiConfig = config;
    aiEnabled.value = !!config;
  }

  /**
   * 刷新本局 AI 用量（token 面板）。
   * 数据源是持久化请求日志（含失败调用），因此刷新页面/回档后数字一致、不依赖内存计数器。
   */
  async function refreshUsage(): Promise<void> {
    const current = runtime;
    if (!current) return;
    try {
      const report = await loadUsageReport(current.worldId, current.timelineId, { scope: "world" });
      if (runtime === current) usage.value = report;
    } catch (e) {
      console.warn("[worldloom] 读取 AI 用量失败：", e);
    }
  }

  /** Create one retrieval summary at the configured interval without delaying the player turn. */
  async function maybeCreateSummary(turnId: string): Promise<void> {
    const current = runtime;
    if (!current) return;
    const state = current.getState();
    const config = aiConfig;
    const signal = sessionController.signal;
    const interval = Math.max(1, Math.floor(
      world.value?.memoryConfig.summaryIntervalTurns ?? world.value?.ruleset.memoryRetention.summaryTriggerTurns ?? 50,
    ));
    if (state.turnCount <= 0 || state.turnCount % interval !== 0) return;
    const taskKey = `${current.timelineId}:${turnId}`;
    if (summaryTasks.has(taskKey)) return;
    summaryTasks.add(taskKey);
    try {
      const summaries = await memoryService.recentSummaries(current.timelineId, 1, state.lastEventSeq);
      if (summaries.some((summary) => summary.turnRange[1] === turnId)) return;
      const previousSeq = summaries.at(-1)?.toSeq ?? 0;
      const history = await eventsRepository.byTimeline(current.timelineId);
      const events = history.filter((event) => event.seq > previousSeq && event.seq <= state.lastEventSeq).sort((a, b) => a.seq - b.seq);
      if (signal.aborted || runtime !== current || events.length === 0) return;
      const result = await memoryService.createSummary(current.worldId, current.timelineId, events, config ?? undefined, true, signal);
      for (const problem of result.problems) console.warn("[worldloom] 记忆摘要：", problem);
    } finally {
      summaryTasks.delete(taskKey);
    }
  }

  const {
    generating: adventureGenerating,
    generationPreview,
    canRetryNarration,
    generateNarration,
    retryNarration,
    stopGeneration: stopAdventureGeneration,
    resetNarration,
  } = useGameNarrative({
    world,
    entries,
    revision,
    submitting,
    lastAction,
    getRuntime: getAdventureRuntime,
    getAiConfig: () => aiConfig,
    getSessionSignal: () => sessionController.signal,
    refreshUsage,
    correctRuntimeFailures,
    landProposals,
    maybeCreateSummary,
  });

  const generating = computed(() => isRoleplay.value ? roleplayGenerating.value : adventureGenerating.value);

  function stopGeneration(): void {
    if (isRoleplay.value) roleplayController?.abort(new DOMException("已停止生成。", "AbortError"));
    else stopAdventureGeneration();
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

  /**
   * 行动幂等键（P2-4）：`act-<turnId>-<内容哈希>`。
   * 玩家路径此前不传 actionId，UI 连点即两个回合；现在同内容重复提交是 duplicate no-op。
   */
  function actionIdOf(turnId: TurnId, type: string, parameters: Record<string, unknown>, targetIds: string[]): GameAction["id"] {
    const content = stableStringify({ type, parameters, targetIds });
    return `act-${turnId}-${fnv1a32Hex(content)}` as GameAction["id"];
  }



  function ensureGame(id: string, requestedTimelineId?: string): Promise<void> {
    const activeTimeline = worldId.value === id ? timelineId.value : undefined;
    const loadingTimeline = loadingSession?.worldId === id ? loadingSession.timelineId : undefined;
    const tl = requestedTimelineId ?? activeTimeline ?? loadingTimeline ?? mainTimelineId(id);
    if (loadingSession?.worldId === id && loadingSession.timelineId === tl) return loadingSession.task;
    if (ready.value && runtime?.worldId === id && runtime.timelineId === tl) {
      // The memory page may have changed the shared index's active scope.
      return isRoleplay.value ? Promise.resolve() : memoryService.load(id, tl);
    }
    reset();
    loading.value = true;
    const signal = sessionController.signal;
    const task = loadGame(id, tl, signal);
    loadingSession = { worldId: id, timelineId: tl, task };
    return task;
  }

  async function loadGame(id: string, tl: string, signal: AbortSignal): Promise<void> {
    try {
      // Finish an already-started write before taking a new snapshot of this timeline.
      if (roleplayCommit) await roleplayCommit.catch(() => undefined);
      if (signal.aborted) return;
      const [definition, meta] = await Promise.all([
        worldsRepository.get(id),
        timelinesRepository.get(tl),
      ]);
      if (signal.aborted) return;
      if (!definition) throw new Error(`世界不存在：${id}`);
      const mainId = mainTimelineId(id);
      const roleplayId = roleplayTimelineId(id);
      if ((meta && meta.worldId !== id) || (!meta && tl !== mainId && tl !== roleplayId)) {
        throw new Error("所选时间线不存在或不属于此世界");
      }

      let loaded = await GameRuntime.load(id, tl);
      if (signal.aborted) return;
      if (!loaded) {
        if (tl !== mainId && tl !== roleplayId) throw new Error("所选时间线没有可恢复的游戏进度");
        loaded = await GameRuntime.startNewGame(definition, {
          name: "旅者",
          startLocationId: definition.locations.find((l) => l.discoveredByDefault)?.id ?? definition.locations[0]?.id,
          startingGold: 100,
        }, { requireExistingWorld: true, mode: tl === roleplayId ? "roleplay" : undefined });
        if (signal.aborted) return;
      }
      const activeRuntime = loaded;
      if (meta && activeRuntime.needsEntityCacheRebuild) {
        try {
          await persistState(activeRuntime, signal);
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof TimelineConflictError) throw error;
          console.warn("[worldloom] 实体缓存重建未完成：", error);
        }
        if (signal.aborted) return;
      }
      const [activeConfig, loadedHistory] = await Promise.all([
        resolveAiConfigForWorld(id),
        narrativeHistoryRepository.byTimeline(tl),
        activeRuntime.mode !== "roleplay" ? memoryService.load(id, tl) : undefined,
      ]);
      if (signal.aborted) return;
      const history = activeRuntime.mode === "roleplay"
        ? loadedHistory.filter((entry) => entry.seq <= activeRuntime.getState().lastEventSeq)
        : loadedHistory;

      if (history.length === 0 && definition.intro?.openingNarration) {
        const opening: NarrativeEntry = {
          id: `opening-${tl}`,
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
        await narrativeHistoryRepository.put(opening, { fence: activeRuntime.committedFence, signal });
        if (signal.aborted) return;
        history.push(opening);
      }

      runtime = activeRuntime;
      isRoleplay.value = activeRuntime.mode === "roleplay";
      worldId.value = id;
      timelineId.value = tl;
      setActivePluginWorld(id);
      aiConfig = activeConfig;
      aiEnabled.value = !!activeConfig;
      entries.value = history;
      if (isRoleplay.value) {
        applySnapshot();
        await refreshUsage();
        if (!signal.aborted) ready.value = true;
        return;
      }
      activeRuntime.onAfterCommit(async (events) => {
        if (signal.aborted || runtime !== activeRuntime) return;
        const config = aiConfig;
        const gameState = activeRuntime.getState();
        const fence = activeRuntime.committedFence;
        // 整理奖励和领取初始技能只做本地维护；可选向量化与 AI 维护也不能因此发起请求。
        const localOnly = events.some((event) => ["SKILL_LEARNED", "LOOT_CLAIMED", "LOOT_DISCARDED"].includes(event.type));
        let committed: Awaited<ReturnType<typeof memoryService.onEventsCommitted>>;
        try {
          committed = await memoryService.onEventsCommitted(id, tl, events, activeRuntime.getStateReader(), true);
        } catch (error) {
          if (signal.aborted) return;
          if (localOnly) {
            console.warn("[worldloom] 本地记忆抽取失败：", (error as Error).message);
            return;
          }
          await handleRuntimeFailures({
            worldId: id,
            timelineId: tl,
            turnId: events[0]?.turnId,
            mode: gameState.world.memoryConfig.errorCorrectionMode ?? "reflection",
            config,
            signal,
            fence,
            issues: [{ scope: "memory", channel: "memory-extraction", summary: (error as Error).message }],
            state: gameState,
          });
          return;
        }
        if (signal.aborted || localOnly) return;
        if (config?.aiEmbeddings && committed.created.length > 0) {
          void memoryService.embedMemories(config, committed.created, events[0]?.turnId as TurnId | undefined, signal)
            .catch((embeddingError) => {
              if (!signal.aborted) console.warn("[worldloom] 新记忆向量生成失败：", (embeddingError as Error).message);
            });
        }
        if (!config?.memoryAutoManagement || memoryMaintenanceInFlight.has(tl)) return;
        const preset = resolveMemoryPreset(gameState.world.memoryConfig, config.modelProfile.contextWindow);
        const timeline = await timelinesRepository.startMemoryMaintenance(
          id, tl, gameState.turnCount, preset.maintenanceIntervalTurns, fence, signal,
        );
        if (signal.aborted || !timeline) return;
        memoryMaintenanceInFlight.add(tl);
        void (async () => {
          try {
            const [eventHistory, currentWorld] = await Promise.all([
              eventsRepository.byTimeline(tl),
              worldsRepository.get(id),
            ]);
            if (signal.aborted) return;
            const maintenance = await manageMemoriesWithAi({
              worldId: id,
              timelineId: tl,
              config,
              events: eventHistory,
              promptCorrections: currentWorld?.memoryConfig.promptCorrections ?? [],
              contextCorrections: timeline.contextCorrections ?? [],
              signal,
            });
            if (signal.aborted) return;
            if (maintenance.processed > 0) await clearTimelineContextCorrections(tl, "memory");
            if (!signal.aborted && runtime === activeRuntime) await memoryService.load(id, tl);
          } catch (error) {
            if (signal.aborted) return;
            console.warn("[worldloom] 定期记忆维护未完成：", (error as Error).message);
            await handleRuntimeFailures({
              worldId: id,
              timelineId: tl,
              turnId: events[0]?.turnId,
              mode: gameState.world.memoryConfig.errorCorrectionMode ?? "reflection",
              config,
              signal,
              fence,
              issues: [{ scope: "memory", channel: "memory-maintenance", summary: (error as Error).message }],
              state: gameState,
            });
          } finally {
            memoryMaintenanceInFlight.delete(tl);
          }
        })();
      });
      attachSnapshotPolicy(activeRuntime);
      applySnapshot();
      await Promise.all([refreshProposals(), refreshUsage()]);
      if (signal.aborted) return;
      useTutorialStore().load(id, definition.intro?.tutorialSteps ?? [], turnCount.value);
      ready.value = true;
    } catch (e) {
      if (!signal.aborted) error.value = (e as Error).message || (e as Error).name || String(e);
    } finally {
      if (!signal.aborted) {
        loading.value = false;
        loadingSession = undefined;
      }
    }
  }

  async function submitRoleplay(message: string): Promise<ActionResult> {
    const current = runtime;
    if (!current || !ready.value || !isRoleplay.value || !player.value) {
      return { ok: false, error: "纯角色扮演场景尚未就绪" };
    }
    if (roleplayController) return { ok: false, error: "上一条剧情仍在处理，请稍候" };
    const playerMessage = message.trim();
    if (!playerMessage) return { ok: false, error: "请输入角色的台词或动作" };
    if (playerMessage.length > MAX_ROLEPLAY_MESSAGE_LENGTH) {
      return { ok: false, error: `台词和动作最多 ${MAX_ROLEPLAY_MESSAGE_LENGTH} 字` };
    }

    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, sessionController.signal]);
    const config = aiConfig;
    const state = current.getState();
    const expectedSeq = state.lastEventSeq;
    const turnId = uuid();
    let commit: Promise<NarrativeEntry> | undefined;
    roleplayController = controller;
    roleplayGenerating.value = true;
    lastError.value = null;
    try {
      const { narration, dialogue, locationId, sceneTitle, source } = await generateRoleplay({
        state, turnId, message: playerMessage, config, history: entries.value, signal,
      });
      signal.throwIfAborted();

      submitting.value = true;
      roleplayGenerating.value = false;
      commit = current.submitRoleplay({ turnId, playerMessage, narration, dialogue, locationId, sceneTitle, expectedSeq, signal });
      roleplayCommit = commit;
      const entry = await commit;
      if (!signal.aborted && runtime === current) {
        entries.value = [...entries.value, entry];
        lastEventSeq.value = entry.seq;
        revision.value += 1;
        if (config && source === "local") useToast().show("AI 未能接续场景，本轮使用本地叙事。", "warning");
      }
      return { ok: true, narration: entry.narration, events: entry.eventTypes };
    } catch (error) {
      if (signal.aborted) return { ok: false, error: "已停止生成。" };
      const message = (error as Error).message || "无法保存本轮剧情";
      if (runtime === current) {
        lastError.value = message;
        if (error instanceof TimelineConflictError) {
          try {
            const latest = await GameRuntime.load(current.worldId, current.timelineId);
            const history = await narrativeHistoryRepository.byTimeline(current.timelineId);
            if (latest && !signal.aborted && runtime === current) {
              runtime = latest;
              entries.value = history.filter((entry) => entry.seq <= latest.getState().lastEventSeq);
              applySnapshot();
              return { ok: false, error: "场景已更新，请重新发送这条消息。" };
            }
          } catch (reloadError) {
            console.warn("[worldloom] 重新读取角色扮演记录失败：", reloadError);
            return { ok: false, error: "无法重新读取剧情，请刷新后再试。" };
          }
        }
      }
      return { ok: false, error: message };
    } finally {
      if (commit && roleplayCommit === commit) roleplayCommit = undefined;
      if (roleplayController === controller) {
        roleplayController = undefined;
        roleplayGenerating.value = false;
        submitting.value = false;
        if (config) void refreshUsage();
      }
    }
  }

  async function submitAction(type: string, parameters: Record<string, unknown> = {}, targetIds: string[] = []): Promise<ActionResult> {
    if (isRoleplay.value) return { ok: false, error: "请在纯角色扮演窗口输入台词或动作" };
    const current = getAdventureRuntime();
    const actorId = player.value?.id;
    if (!current || !ready.value || !actorId) return { ok: false, error: "游戏尚未就绪" };
    if (inCombat.value) return { ok: false, error: "战斗进行中，请在战斗页面下达指令" };
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    lastError.value = null;
    const learningOnly = type === "learn_initial_skills";
    const turnId = nextTurnId();
    try {
      let result: Awaited<ReturnType<GameRuntime["submit"]>>;
      try {
        const actionId = actionIdOf(turnId, type, parameters, targetIds);
        result = await current.submit({ type, actorId, targetIds, parameters, turnId, actionId });
      } catch (e) {
        const message = e instanceof ActionRejectedError ? e.message : (e as Error).message;
        if (runtime === current) {
          // An expired quest may have been settled before the action was rejected.
          applySnapshot();
          lastError.value = message;
          const errorType = toAiError(e, aiConfig ? resolveApiKey(aiConfig) || undefined : undefined).type;
          if (!learningOnly && errorType !== "aborted") {
            await correctRuntimeFailures(turnId, [{ scope: "game", channel: "action-validation", summary: message }]);
          }
        }
        return { ok: false, error: message };
      }

      const success: ActionResult = { ok: true, events: result.events.map((event) => event.type) };
      if (runtime !== current) return success;
      if (!learningOnly) lastAction.value = { type, parameters, targetIds };
      try {
        applySnapshot();
        if (learningOnly) {
          useToast().show("已获得作者配置的初始技能", "success");
          return success;
        }
        useTutorialStore().onCommitted(current.worldId, result.events, quests.value, world.value?.intro?.tutorialSteps ?? []);
        await markStaleBeforeTurn(turnId);
      } catch (error) {
        if (runtime === current) {
          lastError.value = `行动已结算，但回合信息更新失败：${(error as Error).message}`;
          useToast().show(lastError.value, "warning");
        }
      }

      if (!learningOnly && runtime === current) {
        try {
          await generateNarration(result.events, result.events[0]?.turnId ?? turnId);
        } catch (error) {
          if (runtime === current) {
            lastError.value = `行动已结算，但叙事未能保存：${(error as Error).message}`;
            useToast().show(lastError.value, "warning");
          }
        }
      }
      return success;
    } finally {
      if (runtime === current) submitting.value = false;
    }
  }

  async function getEditableWorld(): Promise<WorldDefinition> {
    if (!worldId.value) throw new Error("游戏尚未就绪");
    const definition = await worldsRepository.get(worldId.value);
    if (!definition) throw new Error("世界不存在");
    return deepClone(definition);
  }

  async function updateWorldDefinition(definition: WorldDefinition): Promise<void> {
    if (!runtime || !worldId.value) throw new Error("游戏尚未就绪");
    if (submitting.value || generating.value) throw new Error("请等待当前行动或叙事完成");
    if (definition.id !== worldId.value) throw new Error("不能更改当前世界的 ID");
    const current = runtime;
    await current.updateWorldDefinition(definition);
    if (runtime === current) applySnapshot();
  }

  async function directWorld(operation: GodOperation): Promise<void> {
    const current = runtime;
    if (!current || !ready.value) throw new Error("游戏尚未就绪");
    if (submitting.value || generating.value) throw new Error("请等待当前行动或叙事完成");
    submitting.value = true;
    try {
      await applyGodOperation(current, operation);
      if (runtime === current) applySnapshot();
    } finally {
      if (runtime === current) submitting.value = false;
    }
  }

  function reset(): void {
    sessionController.abort();
    sessionController = new AbortController();
    loadingSession = undefined;
    runtime = null;
    resetNarration();
    roleplayController = undefined;
    roleplayGenerating.value = false;
    isRoleplay.value = false;
    aiConfig = null;
    aiEnabled.value = false;
    lastAction.value = null;
    lastError.value = null;
    error.value = null;
    submitting.value = false;
    loading.value = false;
    ready.value = false;
    worldId.value = null;
    setActivePluginWorld(undefined);
    timelineId.value = null;
    world.value = null;
    player.value = null;
    characters.value = [];
    quests.value = [];
    locations.value = [];
    entries.value = [];
    combat.value = null;
    partyIds.value = [];
    dynamicLocationIds.value = [];
    promises.value = [];
    proposals.value = [];
    usage.value = null;
    worldTime.value = 0;
    turnCount.value = 0;
    lastEventSeq.value = 0;
    pendingLoot.value = [];
    itemInstances.value = [];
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
    dynamicLocationIds,
    usage,
    refreshUsage,
    refreshAiConfig,
    entries,
    generationPreview,
    canRetryNarration,
    worldTime,
    turnCount,
    lastEventSeq,
    revision,
    loading,
    generating,
    submitting,
    error,
    lastError,
    aiEnabled,
    isReady,
    isRoleplay,
    playerLocation,
    partyMembers,
    recruitableNpcs,
    summonableMembers,
    combat,
    inCombat,
    combatActor,
    combatOrder,
    combatEnemies,
    pendingLoot,
    currentLocationLoot,
    resolveLoot,
    playerSkills,
    equippedGear,
    itemInstances,
    learnableInitialSkills,
    skillTargets,
    startCombat: startCombatAction,
    combatAct,
    promises,
    completePromise,
    negotiateTrade,
    acceptTradeDeal,
    npcsHere,
    reachableLocations,
    activeQuests,
    availableQuests,
    currentEnding,
    proposals,
    ensureGame,
    getEditableWorld,
    updateWorldDefinition,
    directWorld,
    submitAction,
    submitRoleplay,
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
