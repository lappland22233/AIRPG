/**
 * 游戏 Store：加载/开始游戏，提交行动，生成叙事（离线本地叙事；配置 AI 时尝试 AI 叙事），
 * 抽取记忆、自动快照，落地 AI 提议事件（auto/conditional 自动进管道，confirm 入库待玩家确认），
 * 并把权威状态映射为只读响应式视图供 UI 使用。
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { GameRuntime, ActionRejectedError } from "@/modules/engine/turn-pipeline";
import type { CombatState } from "@/modules/engine/combat-engine";
import type { CombatActionKind } from "@/modules/engine/combat-turn";
import type { StartCombatOptions } from "@/modules/engine/turn-pipeline";
import type { PromiseRecord } from "@/types";
import { mainTimelineId } from "@/db/repositories/timelines-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { applyGodOperation, type GodOperation } from "@/modules/god/god-director";
import { deepClone } from "@/db/clone";
import { uuid } from "@/db/uuid";
import { memoryService } from "@/modules/memory/memory-service";
import { manageMemoriesWithAi } from "@/modules/memory/ai-memory-manager";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";
import { clearTimelineContextCorrections, handleRuntimeFailures } from "@/modules/memory/error-correction-service";
import type { RuntimeFailureIssue } from "@/modules/memory/error-correction-service";
import { attachSnapshotPolicy } from "@/modules/save/snapshot-manager";
import { fnv1a32Hex } from "@/utils/hash";
import { stableStringify } from "@/utils/stable-stringify";
import { AgentBudget } from "@/modules/ai/agent-runtime";

import { resolveAiConfigForWorld } from "@/modules/ai/ai-config-resolver";
import { toAiError } from "@/modules/ai/error-classifier";
import { resolveApiKey } from "@/modules/ai/secure-config";
import { loadUsageReport, type UsageReport } from "@/modules/ai/usage-service";
import type { ValidatedProposal } from "@/modules/ai/output-validator";
import { type TradeDeal, type TradeOffer, type TradeWant } from "@/modules/ai/trade-service";
import { useTutorialStore } from "@/app/stores/tutorial";
import { useToast } from "@/app/composables/useToast";
import { setActivePluginWorld } from "@/modules/plugin/plugin-storage";
import type { AiActionChoice, AiConfig, CharacterState, GameAction, GameEvent, ItemInstance, LocationRuntime, NarrativeEntry, ProposedEvent, QuestState, TurnId, WorldDefinition } from "@/types";
import type { AiProposalRecord } from "@/types/save";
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
  let lastEvents: GameEvent[] = [];
  const summaryTasks = new Set<string>();
  const memoryMaintenanceInFlight = new Set<string>();

  async function correctRuntimeFailures(turnId: string | undefined, issues: RuntimeFailureIssue[], budget?: AgentBudget, signal?: AbortSignal): Promise<void> {
    if (!worldId.value || !timelineId.value || issues.length === 0) return;
    try {
      const currentWorld = await worldsRepository.get(worldId.value);
      await handleRuntimeFailures({
        worldId: worldId.value,
        timelineId: timelineId.value,
        turnId: turnId as TurnId | undefined,
        mode: currentWorld?.memoryConfig.errorCorrectionMode ?? "reflection",
        config: signal?.aborted ? null : aiConfig,
        budget, signal,
        issues,
        state: runtime?.getState(),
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
    getRuntime: () => runtime,
    applySnapshot,
    generateNarration: (events, turnId, opts) => generateNarration(events, turnId, opts),
    correctRuntimeFailures,
    setLastEvents: (events) => {
      lastEvents = events;
    },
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
    worldId,
    timelineId,
    getRuntime: () => runtime,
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
    worldId,
    player,
    inCombat,
    submitting,
    lastError,
    getRuntime: () => runtime,
    getAiConfig: () => aiConfig,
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
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (submitting.value || generating.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    lastError.value = null;
    try {
      const result = await runtime.resolveLoot(input);
      applySnapshot();
      useToast().show(input.kind === "claim" ? "战利品已领取" : "已放弃剩余战利品", "success");
      return { ok: true, events: result.events.map((event) => event.type) };
    } catch (error) {
      const message = (error as Error).message;
      lastError.value = message;
      return { ok: false, error: message };
    } finally {
      submitting.value = false;
    }
  }

  /**
   * 重新解析 AI 配置（无需刷新页面）。
   * 场景：玩家在「AI 设置」里新建/修改/删除配置后立刻回到游戏继续玩——
   * 修前 `ensureGame` 有 `worldId` 未变即早退的短路，配置在会话内永不生效。
   */
  async function refreshAiConfig(): Promise<void> {
    if (!worldId.value) return;
    aiConfig = await resolveAiConfigForWorld(worldId.value);
    aiEnabled.value = !!aiConfig;
  }

  /**
   * 刷新本局 AI 用量（token 面板）。
   * 数据源是持久化请求日志（含失败调用），因此刷新页面/回档后数字一致、不依赖内存计数器。
   */
  async function refreshUsage(): Promise<void> {
    if (!worldId.value || !timelineId.value) {
      usage.value = null;
      return;
    }
    try {
      usage.value = await loadUsageReport(worldId.value, timelineId.value, { scope: "world" });
    } catch (e) {
      console.warn("[worldloom] 读取 AI 用量失败：", e);
    }
  }

  /** Create one retrieval summary at the configured interval without delaying the player turn. */
  async function maybeCreateSummary(turnId: string): Promise<void> {
    if (!runtime || !worldId.value || !timelineId.value) return;
    const state = runtime.getState();
    const interval = Math.max(1, Math.floor(
      world.value?.memoryConfig.summaryIntervalTurns ?? world.value?.ruleset.memoryRetention.summaryTriggerTurns ?? 50,
    ));
    if (state.turnCount <= 0 || state.turnCount % interval !== 0) return;
    const taskKey = `${timelineId.value}:${turnId}`;
    if (summaryTasks.has(taskKey)) return;
    summaryTasks.add(taskKey);
    try {
      const summaries = await memoryService.recentSummaries(timelineId.value, 1, state.lastEventSeq);
      if (summaries.some((summary) => summary.turnRange[1] === turnId)) return;
      const previousSeq = summaries.at(-1)?.toSeq ?? 0;
      const history = await eventsRepository.byTimeline(timelineId.value);
      const events = history.filter((event) => event.seq > previousSeq && event.seq <= state.lastEventSeq).sort((a, b) => a.seq - b.seq);
      if (events.length === 0) return;
      const result = await memoryService.createSummary(worldId.value, timelineId.value, events, aiConfig ?? undefined);
      for (const problem of result.problems) console.warn("[worldloom] 记忆摘要：", problem);
    } finally {
      summaryTasks.delete(taskKey);
    }
  }

  const {
    generating,
    generationPreview,
    generateNarration,
    retryNarration,
    stopGeneration,
  } = useGameNarrative({
    worldId,
    timelineId,
    world,
    player,
    entries,
    revision,
    submitting,
    lastAction,
    getLastEvents: () => lastEvents,
    getRuntime: () => runtime,
    getAiConfig: () => aiConfig,
    applySnapshot,
    refreshUsage,
    correctRuntimeFailures,
    landProposals,
    maybeCreateSummary,
  });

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



  async function ensureGame(id: string, requestedTimelineId?: string): Promise<void> {
    const tl = requestedTimelineId ?? (worldId.value === id ? timelineId.value : null) ?? mainTimelineId(id);
    if (ready.value && runtime && worldId.value === id && timelineId.value === tl) {
      // The memory page can load a different timeline into the shared index.
      // Restore this adventure's scope when returning without recreating runtime.
      await memoryService.load(id, tl);
      return;
    }
    loading.value = true;
    ready.value = false;
    error.value = null;
    try {
      const definition = await worldsRepository.get(id);
      if (!definition) throw new Error(`世界不存在：${id}`);
      const meta = await timelinesRepository.get(tl);
      if (tl !== mainTimelineId(id) && (!meta || meta.worldId !== id)) throw new Error("所选时间线不存在或不属于此世界");
      if (meta && meta.worldId !== id) throw new Error("所选时间线不属于此世界");
      runtime = null;
      world.value = definition;
      worldId.value = id;
      setActivePluginWorld(id);
      timelineId.value = tl;

      let loaded = await GameRuntime.load(id, tl);
      if (!loaded) {
        if (tl !== mainTimelineId(id)) throw new Error("所选时间线没有可恢复的游戏进度");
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
        const config = aiConfig;
        const gameState = runtime!.getState();
        // 整理奖励和领取初始技能只做本地维护；可选向量化与 AI 维护也不能因此发起请求。
        const localOnly = events.some((event) => ["SKILL_LEARNED", "LOOT_CLAIMED", "LOOT_DISCARDED"].includes(event.type));
        let committed: Awaited<ReturnType<typeof memoryService.onEventsCommitted>>;
        try {
          committed = await memoryService.onEventsCommitted(id, tl, events, runtime!.getStateReader());
        } catch (error) {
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
            issues: [{ scope: "memory", channel: "memory-extraction", summary: (error as Error).message }],
            state: gameState,
          });
          return;
        }
        if (localOnly) return;
        if (config?.aiEmbeddings && committed.created.length > 0) {
          void memoryService.embedMemories(config, committed.created, events[0]?.turnId as TurnId | undefined)
            .catch((embeddingError) => console.warn("[worldloom] 新记忆向量生成失败：", (embeddingError as Error).message));
        }
        if (!config?.memoryAutoManagement) return;
        const timeline = await timelinesRepository.get(tl);
        if (!timeline) return;
        const preset = resolveMemoryPreset(gameState.world.memoryConfig, config.modelProfile.contextWindow);
        const completedTurns = gameState.turnCount;
        const lastAttempt = timeline.lastMemoryMaintenanceTurn ?? 0;
        if (completedTurns - lastAttempt < preset.maintenanceIntervalTurns || memoryMaintenanceInFlight.has(tl)) return;
        timeline.lastMemoryMaintenanceTurn = completedTurns;
        await timelinesRepository.put(timeline);
        memoryMaintenanceInFlight.add(tl);
        void (async () => {
          try {
            const [eventHistory, currentWorld] = await Promise.all([
              eventsRepository.byTimeline(tl),
              worldsRepository.get(id),
            ]);
            const maintenance = await manageMemoriesWithAi({
              worldId: id,
              timelineId: tl,
              config,
              events: eventHistory,
              promptCorrections: currentWorld?.memoryConfig.promptCorrections ?? [],
              contextCorrections: timeline.contextCorrections ?? [],
            });
            if (maintenance.processed > 0) await clearTimelineContextCorrections(tl, "memory");
            if (worldId.value === id && timelineId.value === tl) await memoryService.load(id, tl);
          } catch (error) {
            console.warn("[worldloom] 定期记忆维护未完成：", (error as Error).message);
            await handleRuntimeFailures({
              worldId: id,
              timelineId: tl,
              turnId: events[0]?.turnId,
              mode: gameState.world.memoryConfig.errorCorrectionMode ?? "reflection",
              config,
              issues: [{ scope: "memory", channel: "memory-maintenance", summary: (error as Error).message }],
              state: gameState,
            });
          } finally {
            memoryMaintenanceInFlight.delete(tl);
          }
        })();
      });
      attachSnapshotPolicy(runtime);

      // 配置解析统一走 resolver：世界专属 → 全局 → 任意（修前只查世界专属，
      // 而设置页创建的配置不绑定 worldId → aiConfig 恒为 null，AI 一次都不调用且完全静默）
      aiConfig = await resolveAiConfigForWorld(id);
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
      // 本局 AI 用量（刷新页面后从请求日志恢复）
      await refreshUsage();
      // 教程进度载入（本地偏好，不进存档）：老存档（turnCount > 0）无记录时自动视为已跳过
      useTutorialStore().load(id, definition.intro?.tutorialSteps ?? [], turnCount.value);
      ready.value = true;
    } catch (e) {
      error.value = (e as Error).message || (e as Error).name || String(e);
    } finally {
      loading.value = false;
    }
  }


  async function submitAction(type: string, parameters: Record<string, unknown> = {}, targetIds: string[] = []): Promise<ActionResult> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (inCombat.value) return { ok: false, error: "战斗进行中，请在战斗页面下达指令" };
    // P2-4 防连点：结算未完成前的重复点击直接拒绝（否则两次提交 = 两个回合）
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    lastError.value = null;
    const learningOnly = type === "learn_initial_skills";
    // 新玩家回合：turnId 单调递增（回合失效判定依赖字典序，见 nextTurnId）
    const turnId = nextTurnId();
    try {
      // P2-4 幂等键：同一 turnId + 同一行动内容 ⇒ 同一 actionId（网络/UI 重试不会产生第二个回合）
      const actionId = actionIdOf(turnId, type, parameters, targetIds);
      const result = await runtime.submit({ type, actorId: player.value.id, targetIds, parameters, turnId, actionId });
      applySnapshot();
      if (learningOnly) {
        useToast().show("已获得作者配置的初始技能", "success");
        return { ok: true, events: result.events.map((event) => event.type) };
      }
      lastAction.value = { type, parameters, targetIds };
      lastEvents = result.events;
      // 教程自动推进：完整 GameEvent[] 是模块内私有的 lastEvents，只能在 store 内部挂钩；
      // 同一批事件可一次吞掉多步（含 objectiveCompleted 类步骤，quests 传最新快照）
      useTutorialStore().onCommitted(worldId.value!, lastEvents, quests.value, world.value?.intro?.tutorialSteps ?? []);
      // 回合失效：玩家进入新回合后，遗留的待确认提议一律标 stale
      //（AI 提议是对当时状态的断言，状态前进后落地违反连续性）
      await markStaleBeforeTurn(turnId);
      await generateNarration(result.events, result.events[0]?.turnId ?? turnId);
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      // 行动前的期限结算可能已成功，即使后续行动被拒绝也要显示最新任务状态。
      applySnapshot();
      const message = e instanceof ActionRejectedError ? e.message : (e as Error).message;
      lastError.value = message;
      const errorType = toAiError(e, aiConfig ? resolveApiKey(aiConfig) || undefined : undefined).type;
      if (!learningOnly && errorType !== "aborted") {
        await correctRuntimeFailures(turnId, [{ scope: "game", channel: "action-validation", summary: message }]);
      }
      return { ok: false, error: message };
    } finally {
      submitting.value = false;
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
    await runtime.updateWorldDefinition(definition);
    applySnapshot();
  }

  async function directWorld(operation: GodOperation): Promise<void> {
    if (!runtime) throw new Error("游戏尚未就绪");
    if (submitting.value || generating.value) throw new Error("请等待当前行动或叙事完成");
    submitting.value = true;
    try {
      await applyGodOperation(runtime, operation);
      applySnapshot();
    } finally {
      submitting.value = false;
    }
  }

  function reset(): void {
    runtime = null;
    aiConfig = null;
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
    generationPreview.value = null;
    proposals.value = [];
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
