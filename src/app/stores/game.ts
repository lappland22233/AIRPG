/**
 * 游戏 Store：加载/开始游戏，提交行动，生成叙事（离线本地叙事；配置 AI 时尝试 AI 叙事），
 * 抽取记忆、自动快照，落地 AI 提议事件（auto/conditional 自动进管道，confirm 入库待玩家确认），
 * 并把权威状态映射为只读响应式视图供 UI 使用。
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { GameRuntime, ActionRejectedError } from "@/modules/engine/turn-pipeline";
import type { CombatState } from "@/modules/engine/combat-engine";
import type { PromiseRecord } from "@/types";
import { buildProposalId, verifyProposalEvent, verifyProposalEvents } from "@/modules/engine/proposal-verifier";
import { mainTimelineId } from "@/db/repositories/timelines-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { deepClone } from "@/db/clone";
import { uuid } from "@/db/uuid";
import { memoryService } from "@/modules/memory/memory-service";
import { manageMemoriesWithAi } from "@/modules/memory/ai-memory-manager";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";
import { clearTimelineContextCorrections, handleRuntimeFailures } from "@/modules/memory/error-correction-service";
import type { RuntimeFailureIssue } from "@/modules/memory/error-correction-service";
import { attachSnapshotPolicy } from "@/modules/save/snapshot-manager";
import { buildLocalDialogue, buildNarrativeEntry } from "@/modules/narrative/local-narrator";
import { runNarrativeHooks } from "@/modules/narrative/narrative-hooks";
import type { NarrativeSample } from "@/modules/narrative/repetition-detector";
import { fnv1a32Hex } from "@/utils/hash";
import { stableStringify } from "@/utils/stable-stringify";
import { aiService } from "@/modules/ai/ai-service";
import { decideNpcActions } from "@/modules/ai/npc-agency";
import { resolveAiConfigForWorld } from "@/modules/ai/ai-config-resolver";
import { errorMessage, toAiError } from "@/modules/ai/error-classifier";
import { resolveApiKey } from "@/modules/ai/secure-config";
import { loadUsageReport, type UsageReport } from "@/modules/ai/usage-service";
import { suggestionToAction, sanitizeFavorDelta } from "@/modules/ai/output-validator";
import type { ValidatedProposal } from "@/modules/ai/output-validator";
import { buildGreetings } from "@/modules/relations/greetings";
import { negotiateTrade as negotiateTradeWithAi, type TradeDeal, type TradeOffer, type TradeWant } from "@/modules/ai/trade-service";
import { useTutorialStore } from "@/app/stores/tutorial";
import { useToast } from "@/app/composables/useToast";
import { setActivePluginWorld } from "@/modules/plugin/plugin-storage";
import type { AIStoryResponse, AiActionChoice, AiConfig, CharacterState, DialogueLine, GameAction, GameEvent, LocationRuntime, NarrativeEntry, ProposedEvent, QuestState, TurnId, WorldDefinition } from "@/types";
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
  /** 显示已通过本地清洗的并行 AI 输出，不写入存档，最终条目提交后清除。 */
  const generationPreview = ref<{ narration: string; dialogue: DialogueLine[]; suggestedChoices: AiActionChoice[] } | null>(null);
  const worldTime = ref(0);
  const turnCount = ref(0);
  const lastEventSeq = ref(0);
  const revision = ref(0);
  const loading = ref(false);
  const generating = ref(false);
  /** 行动结算中（P2-4）：UI 据此禁用行动按钮，重复提交被直接拒绝 */
  const submitting = ref(false);
  const error = ref<string | null>(null);
  const aiEnabled = ref(false);
  const lastAction = ref<{ type: string; parameters: Record<string, unknown>; targetIds: string[] } | null>(null);
  const lastError = ref<string | null>(null);
  const ready = ref(false);
  const endingId = ref<string | null>(null);
  /** 待确认的 AI 提议（confirm 级；工作流状态，不进 GameState） */
  const proposals = ref<AiProposalRecord[]>([]);
  /** 运行时由 AI 新增的地点 id（LOCATION_ADDED 归约产物；地图页据此标注「AI 生成」） */
  const dynamicLocationIds = ref<string[]>([]);
  /** 本世界 AI 用量（含各分支与世界生成；来源是持久化请求日志） */
  const usage = ref<UsageReport | null>(null);
  /** 队伍成员 id（由 COMPANION_RECRUITED / COMPANION_DISMISSED 归约写入权威状态） */
  const partyIds = ref<string[]>([]);
  /** 当前战斗会话（运行时状态，非事件；结束状态由 COMBAT_ENDED 事件对齐） */
  const combat = ref<CombatState | null>(null);
  /** 承诺（交易约定）：来自权威状态，任务页展示，可标记完成并领取约定报酬 */
  const promises = ref<PromiseRecord[]>([]);

  let runtime: GameRuntime | null = null;
  let aiConfig: AiConfig | null = null;
  let abortController: AbortController | null = null;
  let lastEvents: GameEvent[] = [];
  const summaryTasks = new Set<string>();
  const memoryMaintenanceInFlight = new Set<string>();

  async function correctRuntimeFailures(turnId: string | undefined, issues: RuntimeFailureIssue[]): Promise<void> {
    if (!worldId.value || !timelineId.value || issues.length === 0) return;
    try {
      const currentWorld = await worldsRepository.get(worldId.value);
      await handleRuntimeFailures({
        worldId: worldId.value,
        timelineId: timelineId.value,
        turnId: turnId as TurnId | undefined,
        mode: currentWorld?.memoryConfig.errorCorrectionMode ?? "reflection",
        config: aiConfig,
        issues,
        state: runtime?.getState(),
      });
    } catch (error) {
      console.warn("[worldloom] 纠错维护未完成：", (error as Error).message);
    }
  }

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
    world.value = state.world;
    dynamicLocationIds.value = state.dynamicLocations.map((l) => l.id);
    partyIds.value = [...state.party];
    combat.value = runtime.getCombat() ? deepClone(runtime.getCombat()!) : null;
    promises.value = state.promises.map((p) => deepClone(p));
    revision.value += 1;
  }

  /** 是否处于进行中的战斗 */
  const inCombat = computed(() => combat.value?.status === "active");
  /** 当前行动者（战斗未开始时为 null） */
  const combatActor = computed(() => {
    const session = combat.value;
    if (!session) return null;
    const id = session.turnOrder[session.currentIndex];
    return characters.value.find((c) => c.id === id) ?? null;
  });
  /** 战斗行动顺序（含阵营、HP、是否当前行动者） */
  const combatOrder = computed(() => {
    const session = combat.value;
    if (!session) return [];
    return session.turnOrder.map((id) => {
      const character = characters.value.find((c) => c.id === id);
      const participant = session.participants.find((p) => p.characterId === id);
      return {
        id,
        name: character?.name ?? id,
        side: participant?.side ?? "enemy",
        hp: character?.hp ?? 0,
        maxHp: character?.maxHp ?? 0,
        dead: !character?.alive,
        current: session.turnOrder[session.currentIndex] === id,
        guarding: participant?.guarding === true,
      };
    });
  });
  /** 可攻击的敌人（存活） */
  const combatEnemies = computed(() => {
    const session = combat.value;
    if (!session) return [];
    return session.participants
      .filter((p) => p.side === "enemy")
      .map((p) => characters.value.find((c) => c.id === p.characterId))
      .filter((c): c is CharacterState => !!c && c.alive);
  });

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

  /** 协商交易：AI 按世界观与 NPC 人格给出接受/还价/拒绝，以及条款（未成交不改变状态） */
  async function negotiateTrade(
    npcId: string,
    want: TradeWant,
    offer: TradeOffer,
  ): Promise<{ ok: boolean; deal?: TradeDeal; dropped?: string[]; error?: string }> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (inCombat.value) return { ok: false, error: "战斗中无法协商交易" };
    const config = aiConfig ?? (await resolveAiConfigForWorld(worldId.value ?? undefined));
    if (!config) return { ok: false, error: "未配置 AI：协商交易需要 AI 扮演 NPC（可先离线用「交易」按钮）" };
    try {
      const result = await negotiateTradeWithAi({ state: runtime.getState(), npcId, want, offer, config });
      return { ok: true, deal: result.deal, dropped: result.dropped };
    } catch (e) {
      await correctRuntimeFailures(undefined, [{ scope: "game", channel: "trade-generation", summary: (e as Error).message }]);
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * 接受协商结果：条款走 `trade` 行动（原子校验），承诺走 `PROMISE_MADE`，然后生成叙事。
   * 因此 AI 只提供「建议」，真正的物权转移仍由引擎校验。
   */
  async function acceptTradeDeal(npcId: string, deal: TradeDeal): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (inCombat.value) return { ok: false, error: "战斗中无法成交交易" };
    if (deal.decision === "refuse") return { ok: false, error: "这笔交易已被拒绝" };
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    const turnId = nextTurnId();
    submitting.value = true;
    try {
      const terms = deal.terms;
      const hasGoods = !!(
        terms.giveGold ||
        terms.receiveGold ||
        (terms.giveItems ?? []).length ||
        (terms.receiveItems ?? []).length
      );
      // 现场定义的角色：先落地（NPC_ADDED），否则后续入队事件会引用不存在的角色
      if (deal.characterDraft) {
        await runtime.submitProposals({
          actionId: `trade-npc-${turnId}` as GameAction["id"],
          turnId,
          events: [
            {
              type: "NPC_ADDED",
              actorId: player.value.id,
              targetIds: [],
              payload: {
                newNpcId: deal.characterDraft.newNpcId,
                name: deal.characterDraft.name,
                description: deal.characterDraft.description,
                personality: deal.characterDraft.personality,
                locationId: player.value.locationId,
                level: deal.characterDraft.level,
                reason: "交易中换来的人",
              },
              reason: "交易角色定义",
              importance: "A",
            },
          ],
        });
      }
      if (hasGoods) {
        // 自定义物品：先把定义落地（ITEM_ADDED），否则 trade 会因为「物品不存在」被原子校验拒绝
        if (deal.itemDraft) {
          await runtime.submitProposals({
            actionId: `trade-item-${turnId}` as GameAction["id"],
            turnId,
            events: [
              {
                type: "ITEM_ADDED",
                actorId: player.value.id,
                payload: {
                  itemId: deal.itemDraft.itemId,
                  name: deal.itemDraft.name,
                  description: deal.itemDraft.description,
                  category: deal.itemDraft.category,
                  rarity: deal.itemDraft.rarity,
                  consumable: deal.itemDraft.consumable,
                  reason: "交易中现场定义的物品",
                },
                reason: "交易物品定义",
                importance: "A",
              },
            ],
          });
        }
        const result = await runtime.submit({
          type: "trade",
          actorId: player.value.id,
          targetIds: [npcId],
          // 只传有值的条款：显式 undefined 会被 schema 判成类型不符（双重保险）
          parameters: Object.fromEntries(
            Object.entries({
              giveGold: terms.giveGold,
              receiveGold: terms.receiveGold,
              giveItems: (terms.giveItems ?? []).length > 0 ? terms.giveItems : undefined,
              receiveItems: (terms.receiveItems ?? []).length > 0 ? terms.receiveItems : undefined,
            }).filter(([, value]) => value !== undefined),
          ),
          turnId,
          actionId: actionIdOf(turnId, "trade", terms as Record<string, unknown>, [npcId]),
        });
        if (deal.promise) {
          await runtime.submitProposals({
            actionId: `trade-promise-${turnId}` as GameAction["id"],
            turnId,
            events: [
              {
                type: "PROMISE_MADE",
                actorId: player.value.id,
                targetIds: [npcId],
                payload: { promiseId: `promise-${uuid().slice(0, 8)}`, npcId, description: deal.promise.description },
                reason: "交易的一部分：以行动换取物品",
                importance: "B",
              },
            ],
          });
        }
        applySnapshot();
        await generateNarration(result.events, turnId);
        return { ok: true, events: result.events.map((e) => e.type) };
      }
      // 角色转移 + 承诺（非物权的部分）：换来的人入队、交出去的人离队
      const extraEvents: ProposedEvent[] = [];
      for (const id of deal.terms.receiveCharacters ?? []) {
        extraEvents.push({
          type: "COMPANION_RECRUITED",
          actorId: player.value.id,
          targetIds: [id],
          payload: { characterId: id, role: "交易得来", reason: "交易的一部分" },
          reason: "交易换来的人",
          importance: "A",
        });
      }
      for (const id of deal.terms.giveCharacters ?? []) {
        extraEvents.push({
          type: "COMPANION_DISMISSED",
          actorId: player.value.id,
          targetIds: [id],
          payload: { characterId: id, reason: "交易中交出的同伴" },
          reason: "交出同伴",
          importance: "A",
        });
      }
      if (deal.promise) {
        extraEvents.push({
          type: "PROMISE_MADE",
          actorId: player.value.id,
          targetIds: [npcId],
          payload: {
            promiseId: `promise-${uuid().slice(0, 8)}`,
            npcId,
            description: deal.promise.description,
            triggerKind: deal.promise.trigger?.kind,
            triggerTargetId: deal.promise.trigger?.targetId,
            triggerRequired: deal.promise.trigger?.required,
            rewardGold: deal.promise.rewardGold,
            rewardItems: deal.promise.rewardItems,
          },
          reason: "答应替对方做事（报酬事成后交付）",
          importance: "B",
        });
      }
      if (extraEvents.length > 0) {
        const extra = await runtime.submitProposals({
          actionId: `trade-extra-${turnId}` as GameAction["id"],
          turnId,
          events: extraEvents,
        });
        applySnapshot();
        await generateNarration(extra.events, turnId);
        return { ok: true, events: extra.events.map((e) => e.type) };
      }
      return { ok: false, error: "条款为空" };
    } catch (e) {
      const message = (e as Error).message;
      lastError.value = message;
      await correctRuntimeFailures(turnId, [{ scope: "game", channel: "event-landing", summary: message }]);
      return { ok: false, error: message };
    } finally {
      submitting.value = false;
    }
  }

  /** 完成承诺（交易约定）：写 PROMISE_FULFILLED，并发放约定的报酬 */
  async function completePromise(promiseId: string): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (inCombat.value) return { ok: false, error: "请先结束战斗" };
    const promise = runtime.getState().promises.find((p) => p.id === promiseId);
    if (!promise) return { ok: false, error: "承诺不存在" };
    if (promise.status !== "pending") return { ok: false, error: "该承诺已结束" };
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    const turnId = nextTurnId();
    submitting.value = true;
    try {
      const events: ProposedEvent[] = [
        { type: "PROMISE_FULFILLED", actorId: player.value.id, targetIds: [promise.npcId], payload: { promiseId }, reason: "完成交易约定", importance: "B" },
      ];
      for (const item of promise.rewardItems ?? []) {
        events.push({
          type: "ITEM_ACQUIRED",
          actorId: player.value.id,
          targetIds: [],
          payload: { itemId: item.itemId, quantity: item.quantity },
          reason: "履行承诺的报酬",
          importance: "B",
        });
      }
      if (promise.rewardGold && promise.rewardGold > 0) {
        events.push({
          type: "GOLD_CHANGED",
          actorId: player.value.id,
          targetIds: [],
          payload: { delta: promise.rewardGold, reason: "履行承诺的报酬" },
          reason: "报酬",
          importance: "B",
        });
      }
      const result = await runtime.submitProposals({ actionId: `promise-${promiseId}-${turnId}` as GameAction["id"], turnId, events });
      applySnapshot();
      await generateNarration(result.events, turnId);
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = (e as Error).message;
      lastError.value = message;
      await correctRuntimeFailures(turnId, [{ scope: "game", channel: "event-landing", summary: message }]);
      return { ok: false, error: message };
    } finally {
      submitting.value = false;
    }
  }

  /** 进入回合制战斗（同地点的存活队友自动参战）；开战本身也走一次叙事 */
  async function startCombatAction(enemyIds: string[]): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    try {
      const result = await runtime.startCombat(enemyIds);
      applySnapshot();
      await generateNarration(result.events, result.events[0]?.turnId ?? "combat-start");
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = (e as Error).message;
      lastError.value = message;
      await correctRuntimeFailures(undefined, [{ scope: "game", channel: "action-validation", summary: message }]);
      return { ok: false, error: message };
    } finally {
      submitting.value = false;
    }
  }

  /**
   * 回合制战斗行动：玩家指令 → 引擎结算「玩家行动 + 后续自动回合」→ 叙事。
   * 引擎保证只有当前行动者能动手；UI 只在那时允许点击。
   */
  async function combatAct(
    kind: "attack" | "defend" | "item" | "flee",
    payload: { targetId?: string; skillId?: string; itemId?: string } = {},
  ): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    try {
      const result = await runtime.combatAct({ actorId: player.value.id, kind, ...payload });
      applySnapshot();
      await generateNarration(result.events, result.events[0]?.turnId ?? "combat");
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = (e as Error).message;
      lastError.value = message;
      await correctRuntimeFailures(undefined, [{ scope: "game", channel: "action-validation", summary: message }]);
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
  async function landProposals(turnId: TurnId, validated: ValidatedProposal, failures: RuntimeFailureIssue[]): Promise<void> {
    if (!runtime || !worldId.value || !timelineId.value) return;
    const toast = useToast();

    // 1) auto/conditional：复核后自动进管道
    const landable = validated.decisions.filter((d) => d.decision.allowed).map((d) => d.event);
    if (landable.length > 0) {
      const check = verifyProposalEvents(landable, runtime.getState());
      for (const r of check.rejected) {
        console.warn(`[worldloom] AI 提议被复核剔除（${r.event.type}）：${r.reason}`);
        failures.push({ scope: "game", channel: "event-validation", summary: r.reason });
      }
      // P2-6：复核剔除不再只写 console——显式提示玩家「哪些提议没落地、为什么」
      if (check.rejected.length > 0) {
        toast.show(
          `AI 有 ${check.rejected.length} 条提议未通过规则复核，已剔除：${check.rejected[0].event.type}（${check.rejected[0].reason}）`,
          "warning",
        );
      }
      const reachable = await filterUnreachableKnowledge(check.accepted);
      for (const dropped of reachable.dropped) {
        console.warn(`[worldloom] AI 提议被知识可达性检查剔除：${dropped}`);
        failures.push({ scope: "game", channel: "knowledge-validation", summary: dropped });
      }
      if (reachable.dropped.length > 0) {
        toast.show(`AI 有 ${reachable.dropped.length} 条知识注入缺少可靠来源，已剔除`, "warning");
      }
      if (reachable.accepted.length > 0) {
        try {
          const result = await runtime.submitProposals({
            // 幂等键与内容无关（P2-5：同一回合以首次落地为准，重试不重复落地）
            actionId: `ai-prop-${turnId}` as GameAction["id"],
            turnId,
            events: reachable.accepted,
          });
          if (!result.duplicate) applySnapshot();
          // P2-6：归约阶段被逐条剔除的提议也要让玩家看到（不再只写 console 后静默）
          const droppedReduction =
            (result.stateDiff.droppedProposals as Array<{ type: string; reason: string }> | undefined) ?? [];
          if (droppedReduction.length > 0) {
            failures.push(...droppedReduction.map((item) => ({ scope: "game" as const, channel: "event-validation", summary: item.reason })));
            toast.show(
              `AI 有 ${droppedReduction.length} 条提议在规则归约阶段失败，已逐条剔除：${droppedReduction[0].type}（${droppedReduction[0].reason}）`,
              "warning",
            );
          }
        } catch (e) {
          // schema / 归约抛错 → 整批丢弃（草稿销毁、内存状态与事件日志不变），保留本地叙事
          console.warn("[worldloom] AI 提议落地失败，已忽略：", e);
          toast.show("AI 提议落地失败，已忽略", "warning");
          failures.push({ scope: "game", channel: "event-landing", summary: (e as Error).message });
        }
      }
    }

    // 2) confirm：入库存 pending 卡片（幂等键 = 提议内容哈希，重试叙事后重建同一张卡）
    const records: AiProposalRecord[] = [];
    const aiBatchActionId = `ai-prop-${turnId}` as GameAction["id"];
    for (const d of validated.decisions) {
      if (d.decision.tier !== "confirm") continue;
      const index = d.index ?? validated.decisions.indexOf(d);
      records.push({
        id: await buildProposalId(turnId, index, d.event),
        worldId: worldId.value,
        timelineId: timelineId.value,
        turnId,
        batchActionId: aiBatchActionId,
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
        console.warn(`[worldloom] AI 提议被拒（restricted）：${d.event.type}——${d.decision.reason}`);
        failures.push({ scope: "game", channel: "event-validation", summary: d.decision.reason });
      }
    }
    for (const r of validated.rejected) {
      console.warn(`[worldloom] AI 提议未通过输出校验（${r.event.type}）：${r.reason}`);
    }

    // 只替换本通道的 pending 卡片；NPC 自主行动使用同一 turnId 的独立批次，不能互相清理。
    const existingPending = (await aiProposalsRepository.byTurn(turnId as TurnId))
      .filter((proposal) => proposal.status === "pending" && proposal.batchActionId === aiBatchActionId);
    if (existingPending.length > 0) await aiProposalsRepository.deleteMany(existingPending.map((proposal) => proposal.id));
    if (records.length > 0) {
      await aiProposalsRepository.putMany(records);
    }
    await refreshProposals();
  }

  /** Run world-configured nearby NPC decisions once per real player turn. */
  async function runNpcAgency(events: GameEvent[], turnId: string): Promise<GameEvent[]> {
    if (!runtime || !aiConfig || !world.value?.narrativeConfig.npcAgency?.enabled || combat.value?.status === "active") return [];
    const controller = new AbortController();
    abortController = controller;
    generating.value = true;
    let committed: GameEvent[] = [];
    try {
      const turnKey = turnId as TurnId;
      const validated = await decideNpcActions({
        state: runtime.getState(),
        config: aiConfig,
        turnId: turnKey,
        events,
        signal: controller.signal,
      });
      if (!validated) return [];

      const batchActionId = `npc-agency-${turnId}` as GameAction["id"];
      const landable = validated.decisions.filter((item) => item.decision.allowed).map((item) => item.event);
      if (landable.length > 0) {
        const checked = verifyProposalEvents(landable, runtime.getState());
        const reachable = await filterUnreachableKnowledge(checked.accepted);
        if (checked.rejected.length > 0 || reachable.dropped.length > 0) {
          useToast().show("部分 NPC 自主行动未通过规则或来源复核，已剔除", "warning");
        }
        if (reachable.accepted.length > 0) {
          const result = await runtime.submitProposals({ actionId: batchActionId, turnId: turnKey, events: reachable.accepted });
          committed = result.events;
          if (!result.duplicate) applySnapshot();
        }
      }

      const pending: AiProposalRecord[] = [];
      for (const item of validated.decisions) {
        if (item.decision.tier !== "confirm") continue;
        const index = item.index ?? validated.decisions.indexOf(item);
        pending.push({
          id: `${await buildProposalId(turnKey, index, item.event)}-npc`,
          worldId: worldId.value!,
          timelineId: timelineId.value!,
          turnId: turnKey,
          batchActionId,
          index,
          event: item.event,
          tier: "confirm",
          confirmPrompt: item.decision.confirmPrompt ?? `NPC 自主提议：${item.event.type}（${item.event.reason}）`,
          status: "pending",
          createdAt: Date.now(),
        });
      }
      if (pending.length > 0) await aiProposalsRepository.putMany(pending);
      await refreshProposals();
      return committed;
    } catch (error) {
      console.warn("[worldloom] NPC 自主决策失败：", error);
      useToast().show(`NPC 自主行动判定未完成：${(error as Error).message}`, "warning");
      return committed;
    } finally {
      if (abortController === controller) abortController = null;
      generating.value = false;
      await refreshUsage();
    }
  }

  /**
   * 知识可达性检查（P2-7）：`NPC_LEARNED_FACT` 的 `sourceEventId` 必须指向**本时间线真实存在的事件**。
   * 归约器只做 `String()` 转换，伪造来源即可给任意 NPC 凭空注入知识；这里以事件日志为准逐条剔除。
   * 无此类事件时不做任何 IO。
   */
  async function filterUnreachableKnowledge(events: ProposedEvent[]): Promise<{ accepted: ProposedEvent[]; dropped: string[] }> {
    const knowledgeEvents = events.filter((e) => e.type === "NPC_LEARNED_FACT");
    if (knowledgeEvents.length === 0 || !timelineId.value) return { accepted: events, dropped: [] };
    const existing = new Set((await eventsRepository.byTimeline(timelineId.value)).map((e) => e.id));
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
    if (inCombat.value) return { ok: false, error: "战斗结束后再确认剧情提议" };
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
      await correctRuntimeFailures(record.turnId, [{ scope: "game", channel: "event-validation", summary: check.reason }]);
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
      console.warn("[worldloom] AI 提议落地失败，已忽略：", e);
      toast.show("AI 提议落地失败，已忽略", "warning");
      await correctRuntimeFailures(record.turnId, [{ scope: "game", channel: "event-landing", summary: (e as Error).message }]);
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
      setActivePluginWorld(id);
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
        const config = aiConfig;
        const gameState = runtime!.getState();
        let committed: Awaited<ReturnType<typeof memoryService.onEventsCommitted>>;
        try {
          committed = await memoryService.onEventsCommitted(id, tl, events, runtime!.getStateReader());
        } catch (error) {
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

  /**
   * 生成叙事（本地草稿 → 可选 AI 覆盖）。
   * `landProposals: false`（重试叙事）时**不重新落地提议与好感度**：同一回合以首次落地为准
   * （P2-5：修前 auto/conditional 被幂等键吞掉、confirm 卡片却按内容哈希重建 → 文本/状态/卡片三者不一致）。
   */
  async function generateNarration(
    events: GameEvent[],
    turnId: string,
    options: { landProposals?: boolean } = {},
  ): Promise<NarrativeEntry> {
    const landProposalsEnabled = options.landProposals !== false;
    let narrativeEvents = events;
    if (landProposalsEnabled) {
      const agencyEvents = await runNpcAgency(events, turnId);
      if (agencyEvents.length > 0) narrativeEvents = [...events, ...agencyEvents];
      lastEvents = narrativeEvents;
    }
    const state = runtime!.getState();
    const [latestWorld, timelineMeta] = await Promise.all([
      worldsRepository.get(state.worldId),
      timelinesRepository.get(state.timelineId),
    ]);
    if (latestWorld) {
      state.world.memoryConfig = latestWorld.memoryConfig;
      if (world.value?.id === latestWorld.id) world.value.memoryConfig = latestWorld.memoryConfig;
    }
    const memoryPreset = resolveMemoryPreset(state.world.memoryConfig, aiConfig?.modelProfile.contextWindow);
    const entry = buildNarrativeEntry(worldId.value!, timelineId.value!, turnId, narrativeEvents, state);
    const runtimeFailures: RuntimeFailureIssue[] = [];
    let aiGenerationSucceeded = false;
    const actionSnapshot = lastAction.value;
    const playerText = actionSnapshot?.parameters.message ?? actionSnapshot?.parameters.intent;
    entry.playerMessage = typeof playerText === "string" && playerText.trim() ? playerText.trim().slice(0, 1000) : undefined;
    const targetCharacters = actionSnapshot?.targetIds.filter((id) => state.characters.get(id)?.kind === "npc") ?? [];
    entry.targetCharacterIds = targetCharacters.length ? [...targetCharacters] : undefined;
    /** 本地叙述器草稿：AI 叙事被冲突判为拒绝时回退到它（叙事不得与权威事实矛盾） */
    const localDraft = entry.narration;
    // AI 提议（AI 叙事成功后才落地；网络/解析失败 = 保留本地叙事、无提议可落地）
    let validated: ValidatedProposal | null = null;
    // favorDelta（AI 对话好感度变化；轻校验后转译成 FAVORABILITY_CHANGED 落地，见 landFavorDelta）
    let favorDelta: AIStoryResponse["favorDelta"];
    /** AI 旁白是否真正采用（失败/冲突/空转时保持 false，用于补本地对白） */
    let aiApplied = false;
    // 历史窗口按世界上下文档位保留，既用于叙事提示也用于连续性检测。
    const narrativeHistory: NarrativeSample[] = entries.value.slice(-memoryPreset.recentTurns).map((item) => ({
      turnId: item.turnId,
      narration: item.narration,
      eventTypes: item.eventTypes ?? [],
      npcActions: (item.dialogue ?? []).filter((line) => line.text.length >= 6).map((line) => line.text),
      sceneTitle: item.sceneTitle,
      playerMessage: item.playerMessage,
      targetCharacterIds: item.targetCharacterIds,
      dialogue: item.dialogue.map((line) => ({ characterId: line.characterId, text: line.text })),
    }));
    // 每个 NPC 最近三条台词：让对白通道避免口头禅复读（只取长度 ≥6 的有效台词）
    const recentNpcLines: Record<string, string[]> = {};
    for (const item of entries.value.slice(-memoryPreset.recentTurns)) {
      for (const line of item.dialogue ?? []) {
        if (line.text.length < 6) continue;
        (recentNpcLines[line.characterId] ??= []).push(line.text);
      }
    }
    for (const id of Object.keys(recentNpcLines)) recentNpcLines[id] = recentNpcLines[id].slice(-3);
    // 可选 AI 叙事（配置存在时覆盖本地草稿；失败则保留本地叙事）
    if (aiConfig && lastAction.value) {
      try {
        abortController = new AbortController();
        generating.value = true;
        generationPreview.value = { narration: "", dialogue: [], suggestedChoices: [] };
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
          promptCorrections: latestWorld?.memoryConfig.promptCorrections ?? [],
          contextCorrections: timelineMeta?.contextCorrections ?? [],
          // P0-1：把真实历史窗口接进导演/重复检测；P0-4：对白通道需要每个 NPC 的近期台词
          narrativeHistory,
          eventTypes: narrativeEvents.map((event) => event.type),
          recentNpcLines,
          onDelta: (delta) => {
            // 服务端已从 JSON 流中抽取纯旁白；预览不落库，解析失败时不会污染历史。
            if (generationPreview.value) generationPreview.value.narration += delta;
            revision.value += 1;
          },
          onDialogueReady: (partial) => {
            // 对白 agent 独立校验完成后马上显示，不等待旁白的质量重试。
            if (generationPreview.value) {
              generationPreview.value.dialogue = partial.lines;
              generationPreview.value.suggestedChoices = partial.suggestedChoices;
            }
            revision.value += 1;
          },
          onValidationRetry: () => {
            if (generationPreview.value) generationPreview.value = { narration: "", dialogue: [], suggestedChoices: [] };
            revision.value += 1;
          },
        });

        aiGenerationSucceeded = true;
        for (const log of result.logs.filter((item) => item.status === "error" || item.status === "timeout")) {
          runtimeFailures.push({ scope: "game", channel: log.channel ?? "generation", summary: `${log.errorType ?? log.status}：${log.errorMessageSanitized ?? "AI 请求失败"}` });
        }
        for (const conflict of result.conflicts.conflicts) {
          runtimeFailures.push({ scope: "game", channel: "local-consistency", summary: conflict.detail, evidence: conflict.kind });
        }
        for (const finding of result.worldValidationFindings ?? []) {
          if (finding.severity === "hard") {
            runtimeFailures.push({ scope: "game", channel: "world-validation", summary: finding.detail, evidence: finding.evidence });
          }
        }
        if (result.worldValidationError) {
          runtimeFailures.push({ scope: "game", channel: "world-validation", summary: result.worldValidationError });
        }
        for (const rejection of result.validated.rejected) {
          runtimeFailures.push({ scope: "game", channel: "event-validation", summary: rejection.reason });
        }
        for (const rejection of result.dialogueRejected) {
          runtimeFailures.push({ scope: "game", channel: "dialogue-validation", summary: rejection.reason });
        }
        for (const issue of result.narrationIssues.filter((item) => item.severity === "hard")) {
          runtimeFailures.push({ scope: "game", channel: "narration-validation", summary: issue.detail });
        }
        if (result.unresolvedWorldConflict) {
          runtimeFailures.push({ scope: "game", channel: "world-validation", summary: "一次定向重写后仍存在有权威依据的硬冲突。" });
        }

        // 旁白复核硬问题（空/空转）：按「叙事不得含糊」原则回退本地，不让玩家读到无信息段落
        const hardIssue = result.narrationIssues.find((issue) => issue.severity === "hard");
        if (hardIssue || !result.response.narration.trim()) {
          entry.narration = localDraft;
          // 单次模式的 facts_only 降级会清空旁白但保留对白：不要连带丢掉可用台词
          entry.dialogue = result.response.dialogue?.length
            ? result.response.dialogue
            : buildLocalDialogue(events, state);
          if (entry.suggestedChoices) delete entry.suggestedChoices;
          validated = null;
          favorDelta = undefined;
          useToast().show(`AI 旁白信息不足，已改用本地叙事：${hardIssue?.detail ?? "旁白为空"}`, "warning");
        } else {
          entry.narration = result.response.narration;
          entry.dialogue = result.response.dialogue ?? [];
          favorDelta = result.response.favorDelta;
          validated = result.validated;
          aiApplied = true;
          // 对白通道失败：旁白保留，对白改用本地生成（只提示一次）
          if (result.dialogueFallback) {
            entry.dialogue = buildLocalDialogue(events, state);
            useToast().show("NPC 对白未通过生成或复核，本回合改用本地对白", "warning");
          } else if (result.dialogueRejected.length > 0) {
            console.warn("[worldloom] 对白复核剔除：", result.dialogueRejected);
          }
        }
        if (result.quality) entry.qualityScore = result.quality;

        // P2-8：冲突检查结果真正被消费——判为 reject 的冲突回退到本地叙事并丢弃本次 AI 提议；
        // 仅需修正（revise）的冲突给出显式提示，但仍采用 AI 文本。
        const conflictReport = result.conflicts;
        if (conflictReport && !conflictReport.ok) {
          const blocking = conflictReport.conflicts.filter((c) => c.action === "reject");
          if (blocking.length > 0) {
            entry.narration = localDraft;
            entry.dialogue = buildLocalDialogue(events, state);
            if (entry.suggestedChoices) delete entry.suggestedChoices;
            validated = null;
            favorDelta = undefined;
            aiApplied = false;
            useToast().show(`AI 叙事与权威事实冲突，已改用本地叙事：${blocking[0].detail}`, "warning");
          } else {
            useToast().show(
              `AI 叙事有 ${conflictReport.conflicts.length} 处需要修正：${conflictReport.conflicts[0].detail}`,
              "warning",
            );
          }
        }
        if (result.unresolvedWorldConflict) {
          entry.narration = localDraft;
          entry.dialogue = buildLocalDialogue(events, state);
          delete entry.suggestedChoices;
          validated = null;
          favorDelta = undefined;
          aiApplied = false;
          useToast().show("校验 Agent 重写后仍发现事实冲突，已回退本地叙事并丢弃 AI 提议", "warning");
        }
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
        if (aiApplied && result.response?.suggestedChoices?.length) {
          entry.suggestedChoices = result.response.suggestedChoices.slice(0, 4).map((c) => {
            const a = suggestionToAction(c, player.value?.id ?? "");
            return { id: c.id, text: c.text, actionType: a.type, parameters: a.parameters, targetIds: a.targetIds };
          });
        }
      } catch (e) {
        // P0-3：无论失败原因（含解析失败/中止），叙事必须回到本地草稿——
        // 修前流式增量已写进 entry.narration，解析失败时会把 `{"narration":…` 原样入库。
        entry.narration = localDraft;
        entry.dialogue = buildLocalDialogue(events, state);
        // 失败必须让玩家看见：修前只写 console.warn，界面上与「AI 未配置」完全无法区分
        // （表现为「NPC 只会沉默点头」）。分类文案来自白名单，不含供应商原文或密钥。
        if ((e as Error).name !== "AbortError") {
          console.warn("[worldloom] AI 叙事失败，使用本地叙事：", e);
          const aiError = toAiError(e, resolveApiKey(aiConfig) || undefined);
          useToast().show(`AI 生成失败，本回合改用本地叙事：${errorMessage(aiError.type)}`, "warning");
          if (aiError.type !== "aborted") {
            const attachedFindings = (e as Error & { worldValidationFindings?: Array<{ severity: string; detail: string; evidence: string }> }).worldValidationFindings ?? [];
            runtimeFailures.push(
              ...attachedFindings.filter((finding) => finding.severity === "hard").map((finding) => ({
                scope: "game" as const,
                channel: "world-validation",
                summary: finding.detail,
                evidence: finding.evidence,
              })),
              { scope: "game", channel: "generation", summary: `${aiError.type}：${aiError.message}` },
            );
          }
        }
      } finally {
        generating.value = false;
        abortController = null;
        // 用量面板实时刷新：成功与失败都记账（失败调用同样写请求日志，见 AiService.logFailure）
        await refreshUsage();
      }
    }
    // 离线 / AI 失败 / AI 合法沉默：本地对白兜底只补「空」的情况，不覆盖模型明确给的空数组语义
    if (!aiApplied && (!entry.dialogue || entry.dialogue.length === 0)) {
      entry.dialogue = buildLocalDialogue(events, state);
    }
    // NPC 主动打招呼注入：本次事件含 PLAYER_MOVED 时，按最后一个 PLAYER_MOVED 的目的地生成招呼，
    // 并进 entry.dialogue 最前面（AI 对白之前）。离线（无 AI）与 AI 覆盖之后都从这里走，
    // 保证最终 entry.dialogue = [...招呼, ...AI/本地对白]。
    // 幂等：随叙事条目持久化，恢复时由 narrativeHistoryRepository.byTimeline 还原，不会重复注入。
    const lastMove = [...narrativeEvents].reverse().find((e) => e.type === "PLAYER_MOVED");
    const arriveAt = lastMove ? String(lastMove.payload.toLocationId ?? "") : "";
    if (arriveAt) {
      const greetings = buildGreetings(state, arriveAt, 3);
      // 本地对白兜底可能已经生成了同一批招呼：按「角色 + 文本」去重，避免重复注入
      const existing = new Set((entry.dialogue ?? []).map((line) => `${line.characterId}#${line.text}`));
      const fresh = greetings.filter((line) => !existing.has(`${line.characterId}#${line.text}`));
      if (fresh.length > 0) entry.dialogue = [...fresh, ...(entry.dialogue ?? [])];
    }
    await narrativeHistoryRepository.put(entry);
    entries.value = [...entries.value, entry];
    generationPreview.value = null;
    // favorDelta 落地在叙事条目落库之后：落地失败只丢好感度批次，玩家回合与叙事绝不回滚
    if (landProposalsEnabled && favorDelta && favorDelta.length > 0) {
      try {
        await landFavorDelta(turnId as TurnId, favorDelta);
      } catch (e) {
        console.warn("[worldloom] 好感度落地失败，已忽略：", e);
        useToast().show("好感度落地失败，已忽略", "warning");
        runtimeFailures.push({ scope: "game", channel: "event-landing", summary: (e as Error).message });
      }
    }
    // AI 提议落地在叙事条目落库之后：落地失败只丢提议批次，玩家叙事绝不回滚
    if (landProposalsEnabled && validated) {
      try {
        await landProposals(turnId as TurnId, validated, runtimeFailures);
      } catch (e) {
        console.warn("[worldloom] AI 提议落地失败，已忽略：", e);
        useToast().show("AI 提议落地失败，已忽略", "warning");
        runtimeFailures.push({ scope: "game", channel: "event-landing", summary: (e as Error).message });
      }
    }
    if (runtimeFailures.length > 0) await correctRuntimeFailures(turnId, runtimeFailures);
    else if (aiGenerationSucceeded && timelineMeta?.contextCorrections?.length) {
      try {
        await clearTimelineContextCorrections(state.timelineId, "game");
      } catch (error) {
        console.warn("[worldloom] 已通过的游戏上下文纠错未能清除：", (error as Error).message);
      }
    }
    if (landProposalsEnabled) {
      void maybeCreateSummary(turnId).catch((error) => console.warn("[worldloom] 定期摘要未完成：", (error as Error).message));
    }
    return entry;
  }

  async function submitAction(type: string, parameters: Record<string, unknown> = {}, targetIds: string[] = []): Promise<ActionResult> {
    if (!runtime || !player.value) return { ok: false, error: "游戏尚未就绪" };
    if (inCombat.value) return { ok: false, error: "战斗进行中，请在战斗页面下达指令" };
    // P2-4 防连点：结算未完成前的重复点击直接拒绝（否则两次提交 = 两个回合）
    if (submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    submitting.value = true;
    lastError.value = null;
    lastAction.value = { type, parameters, targetIds };
    // 新玩家回合：turnId 单调递增（回合失效判定依赖字典序，见 nextTurnId）
    const turnId = nextTurnId();
    try {
      // P2-4 幂等键：同一 turnId + 同一行动内容 ⇒ 同一 actionId（网络/UI 重试不会产生第二个回合）
      const actionId = actionIdOf(turnId, type, parameters, targetIds);
      const result = await runtime.submit({ type, actorId: player.value.id, targetIds, parameters, turnId, actionId });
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
      const errorType = toAiError(e, aiConfig ? resolveApiKey(aiConfig) || undefined : undefined).type;
      if (errorType !== "aborted") {
        await correctRuntimeFailures(turnId, [{ scope: "game", channel: "action-validation", summary: message }]);
      }
      return { ok: false, error: message };
    } finally {
      submitting.value = false;
    }
  }

  /**
   * 重试叙事：只重写叙事文本，**不重新落地提议与好感度**（P2-5）。
   * 同一回合的状态变化以首次落地为准——否则重试产生的不同提议会让文本与状态、确认卡片三者不一致。
   */
  async function retryNarration(): Promise<void> {
    if (!entries.value.length || !lastAction.value || !runtime) return;
    if (submitting.value) {
      useToast().show("上一行动仍在结算中，请稍候", "warning");
      return;
    }
    const last = entries.value[entries.value.length - 1];
    entries.value = entries.value.slice(0, -1);
    await narrativeHistoryRepository.delete(last.id);
    await generateNarration(lastEvents, last.turnId, { landProposals: false });
    applySnapshot();
    useToast().show("已重写叙事文本；本回合的状态变化以首次落地为准（不会重复落地）", "info");
  }

  function stopGeneration(): void {
    abortController?.abort(new DOMException("用户中止", "AbortError"));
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
