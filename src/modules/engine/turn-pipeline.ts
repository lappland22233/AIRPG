/**
 * 回合管道（GameRuntime）：行动 → 校验 → 结算 → 事务提交 → 状态更新。
 * 这是唯一允许变更权威状态的入口；UI 与 AI 都只能通过它提交 GameAction。
 */

import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import { checksumOf } from "@/db/checksum";
import { ENTITY_CACHE_VERSION } from "@/db/entity-cache-key";
import { MAX_ROLEPLAY_MESSAGE_LENGTH } from "@/config/engine-constants";
import type {
  ActionId,
  CommitResult,
  GameAction,
  GameEvent,
  LocationRuntime,
  ProposedEvent,
  TimelineId,
  TurnId,
  WorldDefinition,
  WorldId,
} from "@/types";
import type { GameStateHead, NarrativeEntry, SerializedGameState, Snapshot, TimelineMeta } from "@/types/save";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import { assertTimelineWrite, TIMELINE_WRITE_STORES, timelineWriteFence, TimelineConflictError, type TimelineWriteFence } from "@/db/timeline-write-fence";
import type { CharacterState } from "@/types/character";
import {
  adoptCachedStaticLocationIds,
  applyEvents,
  cloneGameState,
  createEmptyState,
  createStateReader,
  serializeState,
  type GameState,
} from "./game-state";
import { EventStore } from "./event-store";
import { actionTypeRegistry } from "./action-type-registry";
import { buildCoreActionTypes, type ActionContext } from "./core-action-types";
import { validateAction } from "./action-validator";
import { TransactionEngine } from "./transaction-engine";
import { eventTypeRegistry } from "./event-type-registry";
import { validateAgainstSchema } from "./schema-validator";
import { deriveQuestEvents, instantiateQuests } from "./quest-engine";
import { derivePromiseEvents } from "./promise-engine";
import { deriveWeeklyEvents } from "./weekly-quest-engine";
import { deriveEndingEvents } from "./ending-engine";
import { ensureBuiltinConditions, findUnregisteredConditions } from "./builtin-conditions";
import { deriveTimeEvents } from "./time-engine";
import { checkCombatEnd, currentActor, startCombat, type CombatState } from "./combat-engine";
import { planCombatTurn, type CombatActionKind } from "./combat-turn";
import { SeedableRandom, type RandomRecord } from "./random-source";
import { createNpcCharacter, createPlayerCharacter } from "./character-factory";
import { charactersRepository } from "@/db/repositories/characters-repository";
import { questsRepository } from "@/db/repositories/quests-repository";
import { itemsRepository } from "@/db/repositories/items-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { gameStatesRepository, GameStatesRepository } from "@/db/repositories/game-states-repository";
import { mainTimelineId, roleplayTimelineId, timelinesRepository } from "@/db/repositories/timelines-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { formulaRegistry } from "./formula/formula-registry";
import { restoreTimelineState } from "./timeline-recovery";
import { annotateQuestAcceptance, buildExpiredQuestEvents } from "./quest-deadline";
import { characterActionCompletedEvent } from "./skill-events";
import { canFight, normalizeDamageEvents } from "./combat-events";
import { eventTierOf } from "./event-catalog";
import { applyGenesisSeeding, type GenesisSeedingResult } from "./genesis-seed-engine";
import { deriveCascadeEvents } from "./cascade-engine";
import { buildResolveLootEvents } from "./loot-engine";
import type { ResolveLootInput } from "@/types/loot";
import { validateWorld } from "@/modules/world/world-validator";
import { normalizeWorldDefinition } from "@/modules/world/world-serializer";
import { stableStringify } from "@/utils/stable-stringify";
import type { CombatMode } from "@/types/combat-session";

export class StaleRoleplayError extends TimelineConflictError {
  constructor() {
    super();
    this.message = "角色扮演记录已在其他页面更新，请重新提交这条消息。";
    this.name = "StaleRoleplayError";
  }
}

export interface StartCombatOptions {
  mode?: CombatMode;
  includeAllies?: boolean;
  positions?: Record<string, "front" | "back">;
}

export class ActionRejectedError extends Error {
  constructor(
    public readonly reason: string,
    message: string,
  ) {
    super(message);
    this.name = "ActionRejectedError";
  }
}

export interface SubmitActionInput {
  type: string;
  actorId: string;
  targetIds?: string[];
  parameters?: Record<string, unknown>;
  source?: GameAction["source"];
  /** 显式 actionId（重试/恢复时复用，保证幂等） */
  actionId?: ActionId;
  turnId?: TurnId;
}

export interface SubmitRoleplayInput {
  turnId: TurnId;
  playerMessage: string;
  narration: string;
  dialogue: NarrativeEntry["dialogue"];
  sceneTitle?: string;
  locationId?: string;
  expectedSeq?: number;
  signal?: AbortSignal;
}

/** AI 提议事件落地输入（与 submit 差异见 GameRuntime.submitProposals 注释） */
export interface SubmitProposalsInput {
  /** 幂等键：自动批 = `ai-prop-${turnId}`；确认单条 = `ai-confirm-${proposalId}` */
  actionId: ActionId;
  /** 复用来源玩家回合的 turnId（不新开回合） */
  turnId: TurnId;
  /** 已过分级的 auto/conditional，或玩家确认后的 confirm 单条 */
  events: ProposedEvent[];
  expectedSeq?: number;
  preparedId?: string;
  /** 玩家直接导演事件；仅 God 模式可用，不计入探索回合。 */
  director?: boolean;
}

/** 批次主要 actor：出现最多的 actorId（提案可能跨角色），全空则退回 ""（与系统伪行动同语义） */
function mainActorOf(events: ProposedEvent[]): string {
  const counts = new Map<string, number>();
  for (const e of events) {
    if (!e.actorId) continue;
    counts.set(e.actorId, (counts.get(e.actorId) ?? 0) + 1);
  }
  let best = "";
  let bestCount = 0;
  for (const [actorId, count] of counts) {
    if (count > bestCount) {
      best = actorId;
      bestCount = count;
    }
  }
  return best;
}

/* 回合数兜底统计（countPlayerTurns）的**唯一实现**见 `./turn-count`（P2-3：
 * 与存档侧的 deriveTurnCount 合并，避免回档 / 导入后 AI 提议批被当成玩家回合）。 */

/** 派生不动点轮次上界（超出后不再应用新派生事件，避免派生风暴写进不可变日志） */
const MAX_DERIVE_ITERATIONS = 5;

/** 不动点内的局部上下文（不进入事件日志：仅用于本轮去重判定） */
interface DeriveContext {
  /** 本轮已判定出的战斗结束状态（null = 未判定/战斗继续） */
  combatOutcome: CombatState["status"] | null;
}

/** 草稿结算产物 */
interface ResolvedDraft {
  draft: GameState;
  gameEvents: GameEvent[];
  /** 提交成功后写回战斗会话的结束状态（未判定为 null） */
  combatOutcome: CombatState["status"] | null;
  /** 逐条剔除的提议（仅 AI 路径；用于向玩家/日志说明「哪些提议没落地」） */
  droppedProposals: Array<{ type: string; reason: string }>;
  acceptedProposalCount: number;
}

/**
 * 提交失败的可读文案：IndexedDB 唯一索引冲突（seq 竞争/多标签并发）给出可执行建议，
 * 其余错误保持原样（调用方负责展示）。
 */
function describeCommitError(error: unknown): Error {
  let err = error as { name?: string; message?: string; cause?: unknown } | undefined;
  while (err && err.name !== "ConstraintError" && err.cause && err.cause !== err) {
    err = err.cause as typeof err;
  }
  if (err?.name === "ConstraintError") {
    return new Error(
      `本地数据库写入冲突（事件序号唯一索引）：通常由多标签页同时提交同一时间线导致。请刷新页面重建运行时后重试。${err.message ? `（${err.message}）` : ""}`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

export class GameRuntime {
  private preparedProposals = new Map<string, { baseSeq: number; rulesetVersion: number; actionId: ActionId; turnId: TurnId; events: ProposedEvent[]; resolved: ResolvedDraft }>();

  /** Prepare once; commit the exact same materialized events and reducer state. No writes. */
  prepareProposals(input: SubmitProposalsInput): { id: string; baseSeq: number; state: GameState; events: GameEvent[] } {
    this.requireAdventureMode();
    if (input.expectedSeq !== undefined && input.expectedSeq !== this.state.lastEventSeq) {
      throw new ActionRejectedError("precondition_failed", "世界状态已变化，草稿已过期");
    }
    for (const e of input.events) {
      const tier = eventTierOf(e);
      if (tier === "restricted") {
        throw new ActionRejectedError("precondition_failed", `事件类型 ${e.type} 属于受限级别（restricted），禁止进入 AI 预演草稿`);
      }
      if (tier === "confirm") {
        throw new ActionRejectedError("precondition_failed", `事件类型 ${e.type} 需要玩家确认（confirm），不能直接进入自动预演草稿`);
      }
    }
    const action: GameAction = { id: input.actionId, turnId: input.turnId, type: "ai_proposal_batch",
      actorId: mainActorOf(input.events), targetIds: [], parameters: {}, source: "ai_proposal", createdAt: Date.now(), rulesetVersion: this.state.rulesetVersion };
    const events = deepClone(input.events);
    this.assertEventSchemas(events, "proposed");
    const resolved = this.resolveDraft(action, events, { strictDerive: true, tolerantReduction: false });
    const id = uuid();
    this.preparedProposals.set(id, { baseSeq: this.state.lastEventSeq, rulesetVersion: this.state.rulesetVersion, actionId: input.actionId, turnId: input.turnId, events, resolved });
    if (this.preparedProposals.size > 8) this.preparedProposals.delete(this.preparedProposals.keys().next().value!);
    return { id, baseSeq: this.state.lastEventSeq, state: cloneGameState(resolved.draft), events: deepClone(resolved.gameEvents) };
  }

  discardPreparedProposals(id: string): void { this.preparedProposals.delete(id); }

  private state: GameState;
  private readonly eventStore: EventStore;
  private readonly transaction: TransactionEngine;
  private readonly committedResults = new Map<ActionId, CommitResult>();
  private random: SeedableRandom;
  private lastRolls: RandomRecord[] = [];
  private combat?: CombatState;
  /** 提交后钩子（记忆抽取等外围关注点；失败不影响已提交状态） */
  private readonly afterCommitHooks: Array<(events: GameEvent[]) => void | Promise<void>> = [];
  /**
   * 写入串行化闸门（P1-4）：submit / submitProposals / spawnCharacter / startCombat
   * 全部排队执行。这些方法内部都有「读状态 → 改草稿 → swapState → await 提交」的写序列，
   * 并发调用会在 await 处交错，导致 seq 冲突与内存/日志分叉。
   */
  private queueTail: Promise<unknown> = Promise.resolve();

  /** 排队执行：前一个任务无论成败都继续下一个（P2-5 队列隔离：每次入队内部 catch 隔离，任一 rejection 不污染后续） */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queueTail.then(task, task);
    // 链尾只跟踪「已完成」信号，不传播 rejection——确保任一任务的失败不会污染后续队列
    this.queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** 保存玩家编辑的世界设定，保留当前时间线的运行时实体和动态定义。 */
  async updateWorldDefinition(world: WorldDefinition): Promise<void> {
    this.requireAdventureMode();
    return this.enqueue(async () => {
      if (world.id !== this.state.worldId) throw new Error("不能把游戏切换到另一个世界");
      const revised = deepClone(world);
      const stored = await worldsRepository.get(this.state.worldId);
      if (!stored) throw new Error("世界不存在，无法保存设定");
      // 历史事件和快照引用这些定义；随意改写会使已有进度无法重放。
      const protectedFields: Array<keyof WorldDefinition> = [
        "ruleset", "attributeDefinitions", "skills", "initialSkills", "classes", "races",
        "locations", "connections", "factions", "items", "currencies", "quests", "endings",
        "npcs", "intro", "weeklyQuestPool", "narrativeConfig", "memoryConfig", "aiConfigId", "schemaVersion", "createdAt",
      ];
      for (const field of protectedFields) {
        if (stableStringify(revised[field]) !== stableStringify(stored[field])) {
          throw new Error(`游戏中不能直接修改 ${field}：请仅编辑世界文字、世界观与剧情设定，实体和规则须通过游戏事件修改`);
        }
      }
      const validation = validateWorld(revised);
      if (!validation.ok) throw new Error(`世界设定无效：${validation.errors.map(issue => `${issue.path}: ${issue.message}`).join("；")}`);
      GameRuntime.assertConditionsRegistered(revised);
      const appendMissing = <T extends { id: string }>(base: T[], overlay: T[]): T[] => {
        const ids = new Set(base.map(item => item.id));
        return [...base, ...overlay.filter(item => !ids.has(item.id)).map(item => deepClone(item))];
      };
      const merged = {
        ...revised,
        locations: appendMissing(revised.locations, this.state.dynamicLocations),
        connections: appendMissing(revised.connections, this.state.dynamicConnections),
        items: appendMissing(revised.items, this.state.dynamicItems),
      };
      const locationIds = new Set(merged.locations.map(item => item.id));
      if ([...this.state.characters.values()].some(character => character.locationId && !locationIds.has(character.locationId))) {
        throw new Error("不能移除当前角色所在地点；请先将角色移走");
      }
      // 写入成功后才更换内存状态，避免数据库失败造成两份设定不一致。
      // 动态定义本来由事件和快照持久化，不将其意外合并到作者原始世界文档。
      const persistent = { ...revised };
      for (const field of protectedFields) {
        (persistent as unknown as Record<string, unknown>)[field] = deepClone(stored[field]);
      }
      await runInTransaction(TIMELINE_WRITE_STORES, "readwrite", async tx => {
        await assertTimelineWrite(tx, this.worldId, this.timelineId, this.committedFence);
        const store = tx.objectStore("worlds");
        const current = await requestToPromise(store.get(this.worldId) as IDBRequest<WorldDefinition>);
        if (stableStringify(normalizeWorldDefinition(current)) !== stableStringify(stored)) throw new TimelineConflictError();
        store.put(persistent);
      });
      const updated = { ...this.state, world: merged };
      this.state = updated;
      this.transaction.swapState(updated);
      this.preparedProposals.clear();
    });
  }

  /**
   * 写失败回退（P1-4）：仅当内存状态仍是本次草稿时才回退——
   * 无条件回退会覆盖其它已 swap 的提交，使内存状态落后于已落库日志（此后每次提交都撞唯一索引）。
   */
  private rollbackDraft(draft: GameState, previous: GameState, error: unknown): Error {
    if (this.state === draft) {
      this.state = previous;
      this.transaction.swapState(previous);
    } else {
      console.error("[worldloom] 提交失败，但内存状态已被后续提交推进：跳过回退以免覆盖新状态", error);
    }
    return describeCommitError(error);
  }

  /** 提交成功后的战斗会话收口（P1-5：结束状态不领先于事件日志） */
  private applyCombatOutcome(outcome: CombatState["status"] | null): void {
    if (outcome && this.combat && this.combat.status === "active") this.combat.status = outcome;
  }

  private constructor(
    state: GameState,
    fence: TimelineWriteFence,
    readonly needsEntityCacheRebuild = false,
    eventChainIntact = true,
    readonly mode?: TimelineMeta["mode"],
  ) {
    this.state = state;
    this.eventStore = new EventStore(state.worldId, state.timelineId);
    this.transaction = new TransactionEngine(state, fence, eventChainIntact);
    const hashSeed = (id: string): number => {
      let h = 2166136261 >>> 0;
      for (let i = 0; i < id.length; i++) {
        h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
      }
      return h;
    };
    const defaultSeed = hashSeed(state.timelineId || state.worldId || "worldloom");
    this.random = new SeedableRandom(defaultSeed);
    if (state.combatSession) {
      this.combat = deepClone(state.combatSession);
      if (Number.isFinite(state.combatRandomState)) this.random = new SeedableRandom(state.combatRandomState!);
    }
    this.registerActionTypes();
  }

  private requireAdventureMode(): void {
    if (this.mode === "roleplay") {
      throw new ActionRejectedError("precondition_failed", "纯角色扮演模式只接受角色台词和行动描述");
    }
  }

  private registerActionTypes(): void {
    // 行动类型无状态（上下文按调用注入），重复注册安全
    for (const def of buildCoreActionTypes()) {
      actionTypeRegistry.register(def, { override: true });
    }
  }

  /**
   * 启动前校验：世界声明的 custom 条件必须都有求值器。
   * 未注册的条件在求值时静默恒为 false（任务永远无法完成、结局永不触发、通行条件永不成立），
   * 因此这里显式报错，不用「看起来正常的卡死」掩盖问题。
   */
  private static assertConditionsRegistered(world: WorldDefinition): void {
    ensureBuiltinConditions();
    const missing = findUnregisteredConditions(world);
    if (missing.length === 0) return;
    const detail = missing.map((m) => `${m.conditionId}（${m.where}）`).join("；");
    throw new Error(
      `世界《${world.name}》声明了没有求值器的自定义条件：${detail}。若这些条件由插件提供，请先启用对应插件。`,
    );
  }

  /** 开始新游戏：创建主时间线、实例化任务、生成玩家角色（CHARACTER_SPAWNED 事件） */
  static async startNewGame(
    world: WorldDefinition,
    player: {
      name: string;
      classId?: string;
      raceId?: string;
      startLocationId?: string;
      startingGold?: number;
      startingItems?: Array<{ itemId: string; quantity: number }>;
      seed?: string;
    },
    options: { requireExistingWorld?: boolean; mode?: TimelineMeta["mode"] } = {},
  ): Promise<GameRuntime> {
    const isRoleplay = options.mode === "roleplay";
    if (!isRoleplay) GameRuntime.assertConditionsRegistered(world);
    const id = isRoleplay ? roleplayTimelineId(world.id) : mainTimelineId(world.id);
    const existing = isRoleplay ? await timelinesRepository.get(id) : undefined;
    if (existing && (existing.worldId !== world.id || existing.mode !== "roleplay")) {
      throw new Error("角色扮演时间线元数据不匹配");
    }
    if (existing) {
      const initialized = await GameRuntime.load(world.id, id);
      if (initialized) return initialized;
    }
    const timeline: TimelineMeta = existing ?? (isRoleplay
      ? { id, worldId: world.id, mode: "roleplay", createdAt: Date.now(), label: "纯角色扮演" }
      : { id, worldId: world.id, createdAt: Date.now(), label: "主时间线" });
    const state = createEmptyState(world, timeline.id);
    if (!isRoleplay) instantiateQuests(state);
    const previousHead = await gameStatesRepository.getHead(world.id, timeline.id);
    const runtime = new GameRuntime(state, timelineWriteFence(previousHead), false, true, timeline.mode);
    const playerCharacter = createPlayerCharacter(world, isRoleplay ? {
      name: player.name, startLocationId: player.startLocationId, classId: player.classId, raceId: player.raceId,
    } : player);
    playerCharacter.timelineId = timeline.id;
    const roster = world.npcs ?? [];
    const characters = [playerCharacter, ...roster.map(npc => createNpcCharacter(world, timeline.id, {
      id: npc.id,
      name: npc.name,
      description: npc.description,
      locationId: npc.locationId,
      factionId: npc.factionId,
      level: npc.level,
      attributeBonus: npc.attributeBonus,
      personality: npc.personality,
      initialRelationship: npc.initialRelationship
        ? { towardsId: playerCharacter.id, ...npc.initialRelationship }
        : undefined,
    }))];
    const startup: GameAction = {
      id: uuid(), turnId: "startup", type: "system_batch", actorId: playerCharacter.id,
      targetIds: [], parameters: {}, source: "system", createdAt: Date.now(), rulesetVersion: state.rulesetVersion,
    };
    const events = characters.map((character, index) => runtime.toGameEvent({
      type: "CHARACTER_SPAWNED", actorId: character.id, targetIds: [],
      payload: { character }, reason: "初始角色入场", importance: "A",
    }, startup, state.worldTime, index + 1));
    applyEvents(state, events);
    state.lastEventSeq = events.length;

    const companions = roster.filter(npc => npc.isCompanion);
    if (!isRoleplay && companions.length) {
      const companionDraft = runtime.resolveDraft({ ...startup, id: "world-roster-companions" }, companions.map(npc => ({
        type: "COMPANION_RECRUITED",
        actorId: playerCharacter.id,
        targetIds: [npc.id],
        payload: { characterId: npc.id, role: "初始队友", reason: "开局即同行" },
        reason: "初始队友",
        importance: "A",
      })), { strictDerive: true, tolerantReduction: true });
      runtime.state = companionDraft.draft;
      runtime.transaction.swapState(companionDraft.draft);
      events.push(...companionDraft.gameEvents);
    }
    try {
      await runtime.transaction.commit(startup, events, {
        createTimeline: timeline,
        ...(options.requireExistingWorld ? {} : { createWorld: world }),
      });
    } catch (error) {
      if (error instanceof TimelineConflictError) {
        const initialized = await GameRuntime.load(world.id, timeline.id);
        if (initialized && initialized.mode === timeline.mode) return initialized;
      }
      throw error;
    }
    if (!isRoleplay && player.seed) {
      applyGenesisSeeding(runtime.getState(), player.seed);
    }
    return runtime;
  }

  /** 手动播撒开局世界基因种子（微调势力初始关系、宏观环境标签与流言情报） */
  applyGenesisSeed(seed: string): GenesisSeedingResult {
    this.requireAdventureMode();
    return applyGenesisSeeding(this.state, seed);
  }

  /**
   * 角色进入世界（玩家创建/NPC 生成）：发出 CHARACTER_SPAWNED 事件并持久化。
   * NPC 生成也必须走事件——否则事件溯源重建后会丢失。
   */
  async spawnCharacter(character: CharacterState): Promise<CommitResult> {
    this.requireAdventureMode();
    return this.enqueue(() => this.spawnCharacterLocked(character));
  }

  private async spawnCharacterLocked(character: CharacterState): Promise<CommitResult> {
    character.timelineId = this.state.timelineId;
    const action: GameAction = {
      id: uuid(),
      turnId: uuid(),
      type: "spawn_character",
      actorId: character.id,
      targetIds: [],
      parameters: {},
      source: "system",
      createdAt: Date.now(),
      rulesetVersion: this.state.rulesetVersion,
    };
    const draft = cloneGameState(this.state);
    const event: GameEvent = {
      id: uuid(),
      timelineId: this.state.timelineId,
      turnId: action.turnId,
      seq: draft.lastEventSeq + 1,
      type: "CHARACTER_SPAWNED",
      actorId: character.id,
      targetIds: [],
      payload: { character: deepClone(character) },
      occurredAt: draft.worldTime,
      sourceActionId: action.id,
      countsAsPlayerTurn: false,
      rulesetVersion: action.rulesetVersion,
      importance: "A",
    };
    applyEvents(draft, [event]);
    draft.lastEventSeq += 1;
    const previous = this.state;
    this.state = draft;
    this.transaction.swapState(draft);
    let result: CommitResult;
    try {
      result = await this.transaction.commit(action, [event], { since: previous });
    } catch (error) {
      // P1-3：与 submit 一样带回退，避免生成角色失败后内存状态领先于事件日志（留下 seq 空洞）
      throw this.rollbackDraft(draft, previous, error);
    }
    this.committedResults.set(action.id, result);
    await this.runAfterCommitHooks([event]);
    return result;
  }

  private async runAfterCommitHooks(events: GameEvent[]): Promise<void> {
    for (const hook of this.afterCommitHooks) {
      try {
        await hook(events);
      } catch (error) {
        console.warn("[worldloom] 提交后钩子执行失败：", error);
      }
    }
  }

  /** 开始战斗会话（回合制；行动顺序按速度，种子可复现） */
  async startCombat(enemyIds: string[], options: StartCombatOptions = {}): Promise<CommitResult> {
    this.requireAdventureMode();
    return this.enqueue(() => this.startCombatLocked(enemyIds, options));
  }

  private async startCombatLocked(enemyIds: string[], options: StartCombatOptions): Promise<CommitResult> {
    const player = this.getPlayer();
    if (!player) throw new Error("没有玩家角色");
    if (this.combat?.status === "active") throw new Error("正在战斗，无法重复开战");
    if (!canFight(player)) throw new Error("玩家已倒下，无法开战");
    if (options.mode !== undefined && options.mode !== "lethal" && options.mode !== "sparring") throw new Error("无效的战斗模式");
    if (enemyIds.length === 0 || new Set(enemyIds).size !== enemyIds.length) throw new Error("请选择至少一个不重复的敌人");
    for (const id of enemyIds) {
      const target = this.state.characters.get(id);
      if (!target || !canFight(target) || target.locationId !== player.locationId || id === player.id || (this.state.party.includes(id) && options.mode !== "sparring")) {
        throw new Error("对手必须在场且可行动；只有点到为止的比试可选择队友");
      }
    }
    const seed = (Date.now() ^ (this.state.turnCount * 7919)) >>> 0;
    // 队伍参战：同地点的存活队友自动加入己方阵营（在别处的队友来不及赶到，可用「召唤随从」先集结）
    const allies = [
      player.id,
      ...(options.includeAllies === false ? [] : this.state.party.filter((id) => {
        const member = this.state.characters.get(id);
        return !!member && !enemyIds.includes(id) && canFight(member) && member.locationId === player.locationId;
      })),
    ];
    const { combat, events, randomState } = startCombat(this.state, allies, enemyIds, seed, options.mode, { positions: options.positions });
    const previousCombat = this.combat;
    const previousRandom = this.random;
    this.combat = combat;
    this.random = new SeedableRandom(randomState);
    const action: GameAction = {
      id: `combat-start-${uuid()}`,
      turnId: uuid(),
      type: "start_combat",
      actorId: player.id,
      targetIds: enemyIds,
      parameters: {},
      source: "system",
      createdAt: Date.now(),
      rulesetVersion: this.state.rulesetVersion,
    };
    let resolved: ResolvedDraft;
    try {
    // 先手属于敌人/队友时，自动结算至玩家回合，避免进入无法操作的战斗。
    let proposed = events;
    if (currentActor(combat) !== player.id) {
      const opening = planCombatTurn(this.state, combat,
        { actorId: currentActor(combat), kind: "attack" }, this.random, this.lastRolls, () => undefined, player.id);
      proposed = [...proposed, ...opening.events];
      Object.assign(combat, opening.nextCombat);
    }
    proposed = [...proposed, this.combatCheckpoint(combat)];
    this.assertEventSchemas(proposed, "proposed");
    resolved = this.resolveDraft(action, proposed, { strictDerive: false, combatMode: combat.mode });
    } catch (error) {
      this.combat = previousCombat;
      this.random = previousRandom;
      throw error;
    }
    const { draft, gameEvents } = resolved;
    const previous = this.state;
    this.state = draft;
    this.transaction.swapState(draft);
    let result: CommitResult;
    try {
      result = await this.transaction.commit(action, gameEvents, { since: previous });
    } catch (error) {
      // P1-3：写失败时连战斗会话与随机源一起回退（否则会话「已开始」而日志里没有 COMBAT_STARTED）
      this.combat = previousCombat;
      this.random = previousRandom;
      throw this.rollbackDraft(draft, previous, error);
    }
    this.committedResults.set(action.id, result);
    return result;
  }

  private combatCheckpoint(combat: CombatState): ProposedEvent {
    return {
      type: "COMBAT_SESSION_UPDATED", payload: { session: structuredClone(combat), randomState: this.random.snapshot() },
      reason: "保存战斗进度", importance: "C",
    };
  }

  /** 当前战斗会话 */
  getCombat(): CombatState | undefined {
    return this.combat;
  }

  /**
   * 回合制战斗行动（玩家指令）。
   *
   * 流程：校验「是否轮到你」→ 在克隆状态上试算玩家行动 + 随后的自动回合（队友/敌人）
   * → 整批提交（与普通回合共用管道：schema 校验、派生、事务）→ **提交成功后**才推进会话，
   * 因此写失败不会出现「回合已过、日志里却没有这次行动」的分叉。
   */
  async combatAct(input: {
    actorId: string;
    kind: CombatActionKind;
    targetId?: string;
    skillId?: string;
    itemId?: string;
    element?: "fire" | "water" | "lightning" | "oil" | "ice" | "physical";
    actionId?: string;
    expectedSequence?: number;
  }): Promise<CommitResult> {
    this.requireAdventureMode();
    // 在排队前捕获序号；同一画面同时发送的指令复用幂等键。
    const requestedCombatId = this.combat?.id;
    const requestedSequence = input.expectedSequence ?? this.combat?.commandSequence ?? 0;
    const actionId = input.actionId ?? `combat-${requestedCombatId}-${requestedSequence}`;
    return this.enqueue(async () => {
      const duplicate = await this.findDuplicate(actionId);
      if (duplicate) return duplicate;
      const combat = this.combat;
      if (!combat || combat.status !== "active") throw new Error("当前没有进行中的战斗");
      if (combat.id !== requestedCombatId || (combat.commandSequence ?? 0) !== requestedSequence) {
        throw new Error("战斗指令已过期，请按当前行动点重新选择");
      }
      const actor = this.state.characters.get(input.actorId);
      if (actor?.kind !== "player" || !canFight(actor)) throw new Error("只有可行动的玩家能下达战斗指令（还没轮到该角色行动）");
      const expected = currentActor(combat);
      if (expected !== input.actorId) {
        const expectedName = this.state.characters.get(expected)?.name ?? expected;
        throw new Error(`还没轮到该角色行动（当前行动者：${expectedName}）`);
      }
      const randomBefore = this.random.snapshot();
      try {
        const plan = planCombatTurn(this.state, combat, input, this.random, this.lastRolls,
          (skillId) => skillId ? this.state.world.skills.find((s) => s.id === skillId) : undefined);
        const next = plan.nextCombat;
        const result = await this.commitSystemEvents({
          actionId,
          turnId: `combat-r${combat.round}` as TurnId,
          events: [...plan.events, this.combatCheckpoint(next)],
        });
        this.combat = next;
        return result;
      } catch (error) {
        this.random = new SeedableRandom(randomBefore);
        throw error;
      }
    });
  }

  /**
   * 从事件日志重建运行时（刷新/重开页面后恢复）。
   * 事件溯源：权威状态 = 快照（若有）+ 其后的增量事件回放；
   * 无可用快照时退化为空状态 + 全量事件回放。
   * 旧地点缓存仅提供静态地点的记录 ID。可变状态仍由快照和事件重建。
   */
  static async load(worldId: WorldId, timelineId: TimelineId = mainTimelineId(worldId)): Promise<GameRuntime | null> {
    const range = IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]);
    const [world, timeline, head, events, snapshots, cachedLocations] = await runInTransaction([...TIMELINE_WRITE_STORES, "snapshots", "locations"], "readonly", tx => Promise.all([
      requestToPromise(tx.objectStore("worlds").get(worldId) as IDBRequest<WorldDefinition | undefined>),
      requestToPromise(tx.objectStore("timelines").get(timelineId) as IDBRequest<TimelineMeta | undefined>),
      requestToPromise(tx.objectStore("gameStates").get(GameStatesRepository.headId(worldId, timelineId)) as IDBRequest<GameStateHead | undefined>),
      requestToPromise(tx.objectStore("events").index("timelineId_seq").getAll(range) as IDBRequest<GameEvent[]>),
      requestToPromise(tx.objectStore("snapshots").index("timelineId_seq").getAll(range) as IDBRequest<Snapshot[]>),
      requestToPromise(tx.objectStore("locations").index("worldId_timelineId").getAll([worldId, timelineId]) as IDBRequest<LocationRuntime[]>),
    ]));
    const isRootTimeline = timelineId === mainTimelineId(worldId) || timelineId === roleplayTimelineId(worldId);
    if (!world || (events.length === 0 && (!head || (isRootTimeline && head.lastEventSeq === 0)))) {
      return null;
    }
    if (timeline ? timeline.worldId !== worldId : timelineId !== mainTimelineId(worldId)) return null;
    const definition = normalizeWorldDefinition(world);
    if (timeline?.mode !== "roleplay") GameRuntime.assertConditionsRegistered(definition);
    const chain = new EventStore(worldId, timelineId).verifyChain(events);
    if (!chain.ok) {
      console.warn(`[worldloom] 事件链完整性校验未通过：${chain.problems.slice(0, 3).join("；")}`);
    }
    const tail = events.at(-1);
    if (head && head.lastEventSeq !== (tail?.seq ?? 0)) {
      console.warn("[worldloom] 状态头与事件日志不一致，请检查存档完整性后再继续游玩。");
    }
    const { state, snapshot } = await restoreTimelineState({ world: definition, timelineId, events, snapshots, head, mode: timeline?.mode });
    adoptCachedStaticLocationIds(state, definition, cachedLocations, snapshot?.state.locations);
    // v5 的投影曾被同 ID 的其他时间线覆盖，只有完整回放才能补齐缺失记录。
    const needsEntityCacheRebuild = !!head
      && head.entityCacheVersion !== ENTITY_CACHE_VERSION
      && head.lastEventSeq === (tail?.seq ?? 0)
      && chain.ok;
    return new GameRuntime(state, timelineWriteFence(head, tail), needsEntityCacheRebuild, chain.ok, timeline?.mode);
  }

  get committedFence(): Readonly<TimelineWriteFence> {
    return this.transaction.committedFence;
  }

  getState(): GameState {
    return this.state;
  }

  get worldId(): WorldId {
    return this.state.worldId;
  }

  get timelineId(): TimelineId {
    return this.state.timelineId;
  }

  getWorldTime(): number {
    return this.state.worldTime;
  }

  getPlayer(): CharacterState | undefined {
    return [...this.state.characters.values()].find((c) => c.kind === "player");
  }

  getLastRolls(): RandomRecord[] {
    return [...this.lastRolls];
  }

  /** 将玩家台词和叙事原子归档，同时保留时间线序号用于存档与分支。 */
  async submitRoleplay(input: SubmitRoleplayInput): Promise<NarrativeEntry> {
    if (this.mode !== "roleplay") throw new ActionRejectedError("precondition_failed", "当前时间线不是纯角色扮演模式");
    return this.enqueue(async () => {
      input.signal?.throwIfAborted();
      const player = this.getPlayer();
      if (!player) throw new ActionRejectedError("actor_not_found", "角色扮演时间线缺少玩家角色");
      const actionId = `roleplay-${input.turnId}`;
      const [priorEvent] = await this.eventStore.findByActionId(actionId);
      input.signal?.throwIfAborted();
      if (priorEvent) {
        const entries = await narrativeHistoryRepository.byIndex("timelineId_seq", [this.timelineId, priorEvent.seq]);
        input.signal?.throwIfAborted();
        const saved = entries.find((entry) => entry.eventIds.includes(priorEvent.id));
        if (saved) return saved;
        throw new Error("这条角色扮演记录缺少叙事，请检查存档完整性");
      }

      const previous = this.state;
      if (input.expectedSeq !== undefined && input.expectedSeq !== previous.lastEventSeq) throw new StaleRoleplayError();
      const playerMessage = input.playerMessage.trim();
      const narration = input.narration.trim();
      const dialogue = input.dialogue.filter((line) => (
        previous.characters.get(line.characterId)?.kind === "npc" && line.text.trim().length > 0
      ));
      if (!input.turnId || input.turnId === "opening" || input.turnId === "startup" || !playerMessage || playerMessage.length > MAX_ROLEPLAY_MESSAGE_LENGTH || (!narration && dialogue.length === 0)) {
        throw new ActionRejectedError("invalid_parameters", "角色扮演需要有效的玩家输入和叙事回应");
      }
      const createdAt = Date.now();
      const action: GameAction = {
        id: actionId, turnId: input.turnId, type: "roleplay", actorId: player.id,
        targetIds: [], parameters: {}, source: "player", createdAt, rulesetVersion: previous.rulesetVersion,
      };
      const proposed: ProposedEvent = {
        type: "ROLEPLAY_TURN_RECORDED", payload: { playerMessage }, reason: "归档角色扮演对话", importance: "C",
      };
      const seq = previous.lastEventSeq + 1;
      const event = this.toGameEvent(proposed, action, previous.worldTime, seq);
      const locationId = previous.world.locations.find((location) => location.id === input.locationId)?.id;
      const entry: NarrativeEntry = {
        id: uuid(), worldId: this.worldId, timelineId: this.timelineId, turnId: input.turnId,
        seq, playerMessage, narration, dialogue, locationId, sceneTitle: input.sceneTitle?.trim() || undefined,
        eventIds: [event.id], eventTypes: [event.type], createdAt,
      };
      const draft = { ...previous, lastEventSeq: seq };
      this.transaction.swapState(draft);
      try {
        await this.transaction.commit(action, [event], {
          since: previous,
          narrative: entry,
          signal: input.signal,
        });
      } catch (error) {
        this.transaction.swapState(previous);
        if (error instanceof TimelineConflictError) throw new StaleRoleplayError();
        throw describeCommitError(error);
      }
      this.state = draft;
      return entry;
    });
  }

  /** 提交行动（幂等：同一 actionId 重复提交返回既有结果；调用经串行化闸门） */
  async submit(input: SubmitActionInput): Promise<CommitResult> {
    this.requireAdventureMode();
    return this.enqueue(() => this.submitLocked(input));
  }

  private async submitLocked(input: SubmitActionInput): Promise<CommitResult> {
    const randomBefore = this.random.snapshot();
    try {
      return await this.submitPlayerActionLocked(input);
    } catch (error) {
      this.random = new SeedableRandom(randomBefore);
      throw error;
    }
  }

  private async submitPlayerActionLocked(input: SubmitActionInput): Promise<CommitResult> {
    const actionId = input.actionId ?? uuid();
    const duplicate = await this.findDuplicate(actionId);
    if (duplicate) return duplicate;

    const action: GameAction = {
      id: actionId,
      turnId: input.turnId ?? uuid(),
      type: input.type,
      actorId: input.actorId,
      targetIds: input.targetIds ?? [],
      parameters: input.parameters ?? {},
      source: input.source ?? "player",
      createdAt: Date.now(),
      rulesetVersion: this.state.rulesetVersion,
    };

    if (this.combat?.status === "active") {
      throw new ActionRejectedError("precondition_failed", "战斗进行中，请在战斗页面选择攻击、防御、物品或撤退");
    }

    // 1-6 步：校验
    const validation = validateAction(action, this.state);
    if (!validation.ok) {
      throw new ActionRejectedError(validation.reason, validation.detail);
    }

    const countsTurn = input.type !== "learn_initial_skills";
    if (countsTurn) {
      const expired = buildExpiredQuestEvents(this.state);
      if (expired.length) {
        await this.commitSystemEvents({
          actionId: `quest-deadline-${this.state.lastEventSeq}`,
          turnId: action.turnId,
          events: expired,
        });
        // 到期结算可能改变行动前置条件，按最新权威状态复核。
        const currentValidation = validateAction(action, this.state);
        if (!currentValidation.ok) throw new ActionRejectedError(currentValidation.reason, currentValidation.detail);
      }
    }

    // 结算：execute 产出核心事件
    let proposed: ProposedEvent[];
    try {
      proposed = actionTypeRegistry.execute(action.type, {
        actorId: action.actorId,
        targetIds: action.targetIds,
        parameters: action.parameters,
      }, {
        worldId: this.state.worldId,
        timelineId: this.state.timelineId,
        rulesetVersion: this.state.rulesetVersion,
        random: this.random,
        rolls: this.lastRolls,
        readState: this.getStateReader(),
        gameState: this.state,
        combat: this.combat,
      });
    } catch (error) {
      throw new ActionRejectedError("precondition_failed", (error as Error).message);
    }

    if (countsTurn) proposed.push(characterActionCompletedEvent(action.actorId));

    // 事件 Schema 校验（结构校验：载荷必须符合登记 Schema）
    this.assertEventSchemas(proposed, "proposed");

    // 在草稿上归约 + 派生不动点 + 分配 seq（失败则整体丢弃，内存状态不变）
    const { draft, gameEvents, combatOutcome } = this.resolveDraft(action, proposed, { strictDerive: false, playerTurn: countsTurn });
    if (countsTurn) draft.turnCount += 1;

    // 7-8 步：原子提交（写失败：事务回滚 + 条件回退，内存状态不落后于持久层）
    const previous = this.state;
    this.state = draft;
    this.transaction.swapState(draft);
    let result: CommitResult;
    try {
      result = await this.transaction.commit(action, gameEvents, { since: previous });
    } catch (error) {
      throw this.rollbackDraft(draft, previous, error);
    }
    this.committedResults.set(actionId, result);
    this.applyCombatOutcome(combatOutcome);

    // 9-10 步：提交后钩子（记忆索引更新等；异常隔离，不影响已提交状态）
    await this.runAfterCommitHooks(gameEvents);
    return result;
  }

  /** 整理奖励是零耗时的系统事务，不能经过 AI 的逐条容错归约。 */
  async resolveLoot(input: ResolveLootInput & { actionId?: string }): Promise<CommitResult> {
    this.requireAdventureMode();
    return this.enqueue(async () => {
      const selection = {
        kind: input.kind, all: input.all === true,
        itemIds: [...(input.itemIds ?? [])].sort(), currencyIds: [...(input.currencyIds ?? [])].sort(),
      };
      const actionId = input.actionId ?? `loot-${input.dropId}-${await checksumOf(selection)}`;
      const duplicate = await this.findDuplicate(actionId);
      if (duplicate) return duplicate;
      const player = this.getPlayer();
      if (!player) throw new Error("没有玩家角色");
      const events = buildResolveLootEvents(this.state, player.id, input, this.combat?.status === "active");
      return this.commitSystemEvents({ actionId, turnId: `loot-${input.dropId}`, events });
    });
  }

  /** 引擎自身产生的事实严格整批提交；任一事件失败均不保留半完成状态。 */
  private async commitSystemEvents(input: SubmitProposalsInput): Promise<CommitResult> {
    const duplicate = await this.findDuplicate(input.actionId);
    if (duplicate) return duplicate;
    if (!input.events.length) throw new ActionRejectedError("invalid_parameters", "系统结算没有可提交事件");
    const action: GameAction = {
      id: input.actionId, turnId: input.turnId, type: "system_batch", actorId: mainActorOf(input.events),
      targetIds: [], parameters: {}, source: "system", createdAt: Date.now(), rulesetVersion: this.state.rulesetVersion,
    };
    this.assertEventSchemas(input.events, "proposed");
    const resolved = this.resolveDraft(action, input.events, { strictDerive: true });
    const previous = this.state;
    this.state = resolved.draft;
    this.transaction.swapState(resolved.draft);
    let result: CommitResult;
    try {
      result = await this.transaction.commit(action, resolved.gameEvents, { since: previous });
    } catch (error) {
      throw this.rollbackDraft(resolved.draft, previous, error);
    }
    this.committedResults.set(input.actionId, result);
    this.applyCombatOutcome(resolved.combatOutcome);
    await this.runAfterCommitHooks(resolved.gameEvents);
    return result;
  }

  /**
   * AI 提议事件落地：独立的后续 GameAction（`source: "ai_proposal"`），复用来源玩家回合的 `turnId`，
   * **不推进 `turnCount`**（回合数只由玩家回合驱动）。
   *
   * 与 spawn_character / start_combat 完全同构的「伪行动」：独立 GameAction + 自造事件 + 自分配 seq，
   * 因此幂等、seq 分配、deriveAll 不动点、transaction.commit、afterCommit 钩子与 `load()` 重放全部原样复用。
   * 与 submit() 的差异仅三点：
   *   ① 不走 validateAction / actionTypeRegistry.execute（输入直接是已过分级与复核的 ProposedEvent[]）；
   *   ② 不执行 draft.turnCount += 1；
   *   ③ action 构造为 `type: "ai_proposal_batch"`、`source: "ai_proposal"`、actorId = 主要 actor 或 ""。
   * 其余（幂等段 → 事件 Schema 校验 → cloneGameState + applyEvents → deriveAll 不动点 →
   * 连续分配 seq → transaction.commit → committedResults.set → runAfterCommitHooks）与 submit() 一致。
   *
   * 失败隔离（硬约束：玩家回合与叙事绝不回滚）：
   * - schema / 归约抛错 → 整批丢弃：草稿销毁、内存状态不变、不写事件日志，抛 ActionRejectedError，
   *   由 store 降级为 warning toast「AI 提议落地失败，已忽略」；
   * - deriveAll > 5 轮不收敛 → 提议路径整批拒绝（ruleset_conflict）。比 submit 的静默截断严格：
   *   AI 引发的派生风暴不得写入不可变日志（玩家路径维持现状）；
   * - transaction.commit 写失败 → 事务回滚 + swapState 回退到提交前引用；
   * - afterCommit 钩子失败 → 现有 try/catch 隔离。
   */
  async submitProposals(input: SubmitProposalsInput): Promise<CommitResult> {
    this.requireAdventureMode();
    return this.enqueue(() => this.submitProposalsLocked(input));
  }

  private async submitProposalsLocked(input: SubmitProposalsInput): Promise<CommitResult> {
    const actionId = input.actionId;
    if (input.director && !this.state.world.godMode?.enabled) throw new ActionRejectedError("precondition_failed", "请先开启 God 模式");
    if (input.director && input.preparedId) throw new ActionRejectedError("invalid_parameters", "导演操作不使用 AI 预演草稿");
    if (this.combat?.status === "active" && !String(actionId).startsWith("combat-")) {
      throw new ActionRejectedError("precondition_failed", "战斗进行中，不能在战斗页面外结算状态提议");
    }
    const duplicate = await this.findDuplicate(actionId);
    if (duplicate) return duplicate;
    if (input.expectedSeq !== undefined && input.expectedSeq !== this.state.lastEventSeq) throw new ActionRejectedError("precondition_failed", "世界状态已变化，草稿已过期");
    if (input.events.length === 0) {
      throw new ActionRejectedError("invalid_parameters", "AI 提议批次为空，无可落地事件");
    }

    const action: GameAction = {
      id: actionId,
      turnId: input.turnId,
      type: input.director ? "god_director" : "ai_proposal_batch",
      actorId: mainActorOf(input.events),
      targetIds: [],
      parameters: {},
      source: input.director ? "player" : "ai_proposal",
      createdAt: Date.now(),
      rulesetVersion: this.state.rulesetVersion,
    };

    const isConfirmAction = String(actionId).startsWith("ai-confirm-");
    if (!input.director) {
      for (const e of input.events) {
        const tier = eventTierOf(e);
        if (tier === "restricted") {
          throw new ActionRejectedError("precondition_failed", `事件类型 ${e.type} 属于受限级别（restricted），禁止 AI 提议落地`);
        }
        if (tier === "confirm" && !isConfirmAction) {
          throw new ActionRejectedError("precondition_failed", `事件类型 ${e.type} 需要玩家确认（confirm），不能直接由 AI 批次自动落地`);
        }
      }
    }

    let resolved: ResolvedDraft;
    try {
      this.assertEventSchemas(input.events, "proposed");
      if (input.preparedId) {
        const prepared = this.preparedProposals.get(input.preparedId);
        if (!prepared || prepared.baseSeq !== this.state.lastEventSeq || prepared.rulesetVersion !== this.state.rulesetVersion || prepared.actionId !== input.actionId || prepared.turnId !== input.turnId || JSON.stringify(prepared.events) !== JSON.stringify(input.events)) {
          throw new ActionRejectedError("precondition_failed", "预演草稿不存在、已过期或与提交内容不一致");
        }
        resolved = prepared.resolved;
        this.preparedProposals.delete(input.preparedId);
      } else resolved = this.resolveDraft(action, input.events, { strictDerive: true, tolerantReduction: !input.director });
    } catch (error) {
      // 整批丢弃：草稿销毁（未 swapState、未 commit），内存权威状态与事件日志均不变
      if (error instanceof ActionRejectedError) throw error;
      throw new ActionRejectedError("precondition_failed", `AI 提议落地失败：${(error as Error).message}`);
    }

    // 全部提议都在归约阶段失败 → 什么都不落地（避免写入「空批次」却把提议标记为已落地的假象）
    if (resolved.droppedProposals.length > 0 && resolved.acceptedProposalCount === 0) {
      const detail = resolved.droppedProposals.map((d) => `${d.type}（${d.reason}）`).join("；");
      throw new ActionRejectedError(
        "precondition_failed",
        `AI 提议全部在归约阶段失败，已整批忽略${detail ? `：${detail}` : ""}`,
      );
    }

    const previous = this.state;
    this.state = resolved.draft;
    this.transaction.swapState(resolved.draft);
    let result: CommitResult;
    try {
      result = await this.transaction.commit(action, resolved.gameEvents, { since: previous });
    } catch (error) {
      // 写失败：事务回滚 + 条件回退（内存状态不落后于持久层）
      throw this.rollbackDraft(resolved.draft, previous, error);
    }
    this.committedResults.set(actionId, result);
    this.applyCombatOutcome(resolved.combatOutcome);
    await this.runAfterCommitHooks(resolved.gameEvents);
    return {
      ...result,
      stateDiff: { ...result.stateDiff, droppedProposals: resolved.droppedProposals },
    };
  }

  /** 幂等段：内存（committedResults）+ 持久层（transaction.findCommitted，跨会话）双查 */
  private async findDuplicate(actionId: ActionId): Promise<CommitResult | null> {
    const cached = this.committedResults.get(actionId);
    if (cached) return { ...cached, duplicate: true };

    // 持久层幂等（跨会话恢复场景）
    const persisted = await this.transaction.findCommitted(actionId);
    if (persisted.length > 0) {
      const result: CommitResult = {
        actionId,
        committed: true,
        duplicate: true,
        events: persisted,
        stateDiff: { restoredFromLog: true, eventCount: persisted.length },
      };
      this.committedResults.set(actionId, result);
      return result;
    }
    return null;
  }

  /**
   * 事件 Schema 校验（结构校验：载荷必须符合登记 Schema）。
   * proposed 阶段：事件类型必须已登记（未登记 = 拒绝）；
   * derived 阶段：未登记类型跳过 Schema 校验（插件事件降级加载，交由归约器处理）。
   */
  private assertEventSchemas(proposed: ProposedEvent[], phase: "proposed" | "derived"): void {
    for (const event of proposed) {
      const schema = eventTypeRegistry.schemaOf(event.type);
      if (!schema) {
        if (phase === "proposed") {
          throw new ActionRejectedError("ruleset_conflict", `未登记的事件类型：${event.type}`);
        }
        continue;
      }
      const check = validateAgainstSchema(event.payload, schema);
      if (!check.ok) {
        const label = phase === "derived" ? "派生事件" : "事件";
        throw new ActionRejectedError("invalid_parameters", `${label} ${event.type} 载荷不合法：${check.errors.join("；")}`);
      }
    }
  }

  /**
   * 归约 + 派生不动点 + seq 分配（submit / submitProposals 共用；任何抛错都只影响草稿）。
   *
   * 不定点收敛（P1-5）：`strictDerive: true`（AI 提议路径）整批拒绝；
   * `false`（玩家路径）停止派生并告警——**超限轮次的派生事件既不应用也不入日志**，
   * 草稿与事件日志保持同一截断点（修前是把该轮改动留在草稿里、事件被丢弃）。
   */
  private resolveDraft(
    action: GameAction,
    proposed: ProposedEvent[],
    opts: { strictDerive: boolean; tolerantReduction?: boolean; playerTurn?: boolean; combatMode?: CombatMode },
  ): ResolvedDraft {
    let draft = cloneGameState(this.state);
    const occurredAt = this.state.worldTime;
    const baseSeq = draft.lastEventSeq;
    const gameEvents: GameEvent[] = [];
    proposed = normalizeDamageEvents(draft, annotateQuestAcceptance(draft, proposed, draft.turnCount + (opts.playerTurn ? 1 : 0)), opts.combatMode);
    // 归约（P2-6）：AI 提议路径逐条归约——单条归约失败只剔除该条，不连坐同批合法事件；
    // 玩家路径仍整批归约（行动由引擎自己生成，失败的整批拒绝更安全）
    const accepted: ProposedEvent[] = [];
    const droppedProposals: Array<{ type: string; reason: string }> = [];
    if (opts.tolerantReduction) {
      for (const event of proposed) {
        const candidate = cloneGameState(draft);
        const materialized = this.toGameEvent(event, action, occurredAt, baseSeq + gameEvents.length + 1);
        try {
          applyEvents(candidate, [materialized]);
          draft = candidate;
          accepted.push(event);
          gameEvents.push(materialized);
        } catch (error) {
          droppedProposals.push({ type: event.type, reason: (error as Error).message });
        }
      }
      if (droppedProposals.length > 0) {
        console.warn(
          `[worldloom] AI 提议中有 ${droppedProposals.length} 条归约失败，已逐条剔除：` +
            droppedProposals.map((d) => `${d.type}（${d.reason}）`).join("；"),
        );
      }
    } else {
      const materialized = proposed.map((e, index) => this.toGameEvent(e, action, occurredAt, baseSeq + index + 1));
      applyEvents(draft, materialized);
      accepted.push(...proposed);
      gameEvents.push(...materialized);
    }

    // 派生：任务目标/阶段/完成 + 定时事件（同事务，fixpoint 有界）
    const ended = accepted.find((event) => event.type === "COMBAT_ENDED");
    const ctx: DeriveContext = { combatOutcome: ended ? ended.payload.outcome as CombatState["status"] : null };
    let derived = this.deriveAll(draft, accepted, ctx);
    let iterations = 0;
    while (derived.length > 0) {
      if (iterations >= MAX_DERIVE_ITERATIONS) {
        if (opts.strictDerive) {
          throw new ActionRejectedError(
            "ruleset_conflict",
            `AI 提议引发的派生事件在 ${iterations} 轮后仍不收敛，整批拒绝（派生风暴不得写入不可变日志）`,
          );
        }
        console.warn(
          `[worldloom] 派生事件在 ${iterations} 轮后仍不收敛：已停止派生，本轮及之后的派生事件未写入（状态与事件日志保持同一截断点）`,
        );
        break;
      }
      derived = normalizeDamageEvents(draft, derived);
      const derivedEvents = derived.map((e, index) => this.toGameEvent(e, action, occurredAt, baseSeq + gameEvents.length + index + 1));
      this.assertEventSchemas(derived, "derived");
      applyEvents(draft, derivedEvents);
      gameEvents.push(...derivedEvents);
      derived = this.deriveAll(draft, derived, ctx);
      iterations += 1;
    }

    // 战斗外的非致死伤害没有战斗结束事件；同一行动结束时让新近被击倒者恢复行动能力。
    if (!this.combat || this.combat.status !== "active") {
      const knockedDown = new Set(gameEvents.filter((event) => event.type === "CHARACTER_INCAPACITATED").map((event) => String(event.payload.characterId)));
      const recovery: ProposedEvent[] = [...knockedDown].flatMap((characterId) => {
        const character = draft.characters.get(characterId);
        return character?.alive && character.actionState === "incapacitated"
          ? [{ type: "CHARACTER_RECOVERED", payload: { characterId, hp: 1 }, targetIds: [characterId], reason: "非致死伤害后恢复行动", importance: "B" as const }]
          : [];
      });
      this.assertEventSchemas(recovery, "derived");
      const recoveryEvents = recovery.map((event, index) => this.toGameEvent(event, action, occurredAt, baseSeq + gameEvents.length + index + 1));
      applyEvents(draft, recoveryEvents);
      gameEvents.push(...recoveryEvents);
    }

    // 归约与落库共用同一批事件 ID，状态中的来源引用才能指向实际日志。
    draft.lastEventSeq = baseSeq + gameEvents.length;
    return { draft, gameEvents, combatOutcome: ctx.combatOutcome, droppedProposals, acceptedProposalCount: accepted.length };
  }

  /** 注册提交后钩子 */
  onAfterCommit(hook: (events: GameEvent[]) => void | Promise<void>): void {
    this.afterCommitHooks.push(hook);
  }

  private deriveAll(draft: GameState, trigger: ProposedEvent[], ctx: DeriveContext): ProposedEvent[] {
    // 阶段五长局优化：派生虚拟事件复用确定性结构，消除无谓 uuid() 分配
    const asEvents: GameEvent[] = trigger.map((e, index) => ({
      id: `derive-evt-${index}`,
      timelineId: this.state.timelineId,
      turnId: "derive-turn",
      seq: 0,
      type: e.type,
      actorId: e.actorId ?? "",
      targetIds: e.targetIds ?? [],
      payload: e.payload,
      occurredAt: draft.worldTime,
      sourceActionId: "derive-action",
      countsAsPlayerTurn: false,
      rulesetVersion: draft.rulesetVersion,
      importance: e.importance,
    }));
    // 周任务刷新排在任务推导之前（不挂 deriveTimeEvents：开局无时间推进也要拿到当周任务）
    const derived: ProposedEvent[] = [...deriveWeeklyEvents(draft)];
    derived.push(...deriveQuestEvents(draft, asEvents));
    // 承诺触发器（可编程任务条件）：满足才发报酬，玩家不能「点一下领取」
    derived.push(...derivePromiseEvents(draft, asEvents));
    derived.push(...deriveEndingEvents(draft));
    // 临界点蝴蝶效应级联判定（势力好感破阈值引发战争与封城）
    derived.push(...deriveCascadeEvents(draft, trigger));
    const timeAdvanced = trigger.find((e) => e.type === "WORLD_TIME_ADVANCED");
    if (timeAdvanced) {
      derived.push(...deriveTimeEvents(draft, Number(timeAdvanced.payload.from ?? draft.worldTime)));
    }
    // 战斗结束判定（阵营全灭/玩家倒地）：纯函数判定 + 本轮只判一次（ctx 去重，掉落不会重复）
    if (this.combat && this.combat.status === "active" && !ctx.combatOutcome) {
      const end = checkCombatEnd(draft, this.combat);
      if (end.outcome) ctx.combatOutcome = end.outcome;
      derived.push(...end.events);
    }
    return derived;
  }

  private toGameEvent(proposed: ProposedEvent, action: GameAction, occurredAt: number, seq = 0): GameEvent {
    return {
      id: uuid(),
      timelineId: this.state.timelineId,
      turnId: action.turnId,
      seq,
      type: proposed.type,
      actorId: proposed.actorId ?? action.actorId,
      targetIds: proposed.targetIds ?? [],
      payload: proposed.payload,
      occurredAt,
      sourceActionId: action.id,
      countsAsPlayerTurn: !["spawn_character", "system_batch", "ai_proposal_batch", "god_director", "start_combat", "derive", "learn_initial_skills", "roleplay"].includes(action.type),
      rulesetVersion: action.rulesetVersion,
      importance: proposed.importance,
    };
  }

  /** 只读状态门面（行动/插件/记忆抽取共用） */
  getStateReader() {
    return createStateReader(this.state);
  }

  /** 序列化当前状态（存档/调试） */
  serialize(): SerializedGameState {
    return serializeState(this.state);
  }

  /** 当前规则版本 */
  getRulesetVersion(): number {
    return this.state.rulesetVersion;
  }

  /** 同步公式注册表为当前世界规则（世界切换时调用） */
  syncFormulaRegistry(): void {
    formulaRegistry.setRuleset(this.state.world.ruleset);
  }
}
