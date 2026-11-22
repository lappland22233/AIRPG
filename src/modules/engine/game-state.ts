/**
 * 权威游戏状态（内存态）+ 事件归约器（applyEvents）。
 * 状态只能通过 applyEvents 变更——这是"AI 不得直接改状态"的机制保证。
 */

import { deepClone } from "@/db/clone";
import type {
  CharacterState,
  EntityId,
  GameEvent,
  ItemDefinition,
  ItemInstance,
  LocationConnection,
  LocationDefinition,
  LocationRuntime,
  PromiseRecord,
  QuestDefinition,
  QuestState,
  WorldDefinition,
  WorldId,
  TimelineId,
} from "@/types";
import type { SerializedGameState } from "@/types/save";
import { getPluginEventReducer } from "./plugin-reducer-registry";
import type { LootDrop } from "@/types/loot";
import type { CombatState } from "@/types/combat-session";
import { applySkillEvent } from "./skill-events";
import { applyLootEvent, isLootDrop } from "./loot-events";
import { applyQuestEvent } from "./reducers/quest-reducer";
import { applyInventoryEvent } from "./reducers/inventory-reducer";
import { applyCharacterEvent } from "./reducers/character-reducer";
import { applyCombatEvent } from "./reducers/combat-reducer";
import { applyWorldEvent } from "./reducers/world-reducer";

export interface GameState {
  worldId: WorldId;
  timelineId: TimelineId;
  /** 世界定义快照（运行时依据；规则版本见 rulesetVersion） */
  world: WorldDefinition;
  characters: Map<string, CharacterState>;
  itemInstances: Map<string, ItemInstance>;
  quests: Map<string, QuestState>;
  /** key = locationId */
  locationRuntime: Map<string, LocationRuntime>;
  /**
   * 运行时由 AI（`LOCATION_ADDED`）新增的地点：与 `world.locations` 双写（便于全部既有查询零改造），
   * 额外保留一份叠加层以随快照/导出持久化——世界文档本身保持作者原始定义不变。
   */
  dynamicLocations: LocationDefinition[];
  /** 与 dynamicLocations 同批新增的连接 */
  dynamicConnections: LocationConnection[];
  /** 运行时由 AI（`ITEM_ADDED`）新增的物品定义：与 world.items 双写，叠加层随快照持久化 */
  dynamicItems: ItemDefinition[];
  /** 运行时由 AI（`QUEST_ADDED`）新增的任务定义：与 world.quests 双写，叠加层随快照持久化 */
  dynamicQuests: QuestDefinition[];
  /**
   * 队伍成员（角色 id，按加入顺序）。队伍成员会随玩家移动、参与战斗、可被召唤到身边。
   * 加入与离队一律经 `COMPANION_RECRUITED` / `COMPANION_DISMISSED` 事件归约写入。
   */
  party: string[];
  pendingLoot: Map<string, LootDrop>;
  combatSession?: CombatState;
  combatRandomState?: number;
  factionRelations: Record<string, number>;
  promises: PromiseRecord[];
  worldTime: number;
  turnCount: number;
  lastEventSeq: number;
  rulesetVersion: number;
  /** 已触发的结局（由 ENDING_TRIGGERED 事件归约；一经触发不再重复） */
  currentEndingId?: EntityId;
  /** 最近一次刷新周任务的周序号（WEEKLY_QUESTS_ROLLED 归约结果；缺省 = 尚未刷新） */
  weeklyWeekIndex?: number;
  /** 开局世界基因种子（确定性多周目初态与演化基准） */
  genesisSeed?: string;
  /** 开局宏观环境变故标签（干旱、庆典、兽潮等） */
  environmentConditions?: string[];
  /** 进行中的阵营战争 */
  activeWars?: Array<{ factionAId: string; factionBId: string; declaredAt: number }>;
}

export function createEmptyState(world: WorldDefinition, timelineId: TimelineId): GameState {
  const locationRuntime = new Map<string, LocationRuntime>();
  for (const loc of world.locations) {
    locationRuntime.set(loc.id, defaultLocationRuntime(loc, world.id, timelineId));
  }
  const factionRelations: Record<string, number> = {};
  for (const faction of world.factions) factionRelations[faction.id] = faction.defaultRelation;
  return {
    worldId: world.id,
    timelineId,
    world,
    characters: new Map(),
    itemInstances: new Map(),
    quests: new Map(),
    locationRuntime,
    dynamicLocations: [],
    dynamicConnections: [],
    dynamicItems: [],
    dynamicQuests: [],
    party: [],
    pendingLoot: new Map(),
    factionRelations,
    promises: [],
    worldTime: world.ruleset.time.startWorldTime,
    turnCount: 0,
    lastEventSeq: 0,
    rulesetVersion: world.ruleset.version,
    genesisSeed: undefined,
    environmentConditions: [],
  };
}

function defaultLocationRuntime(location: LocationDefinition, worldId: WorldId, timelineId: TimelineId): LocationRuntime {
  return {
    id: `loc-rt-${location.id}`,
    worldId,
    timelineId,
    locationId: location.id,
    discovered: location.discoveredByDefault,
    visitedCount: 0,
    occurredEventIds: [],
  };
}

/** Preserve a legacy projection ID when no snapshot supplied the static location's identity. */
export function adoptCachedStaticLocationIds(
  state: GameState,
  world: Pick<WorldDefinition, "locations">,
  cached: readonly Pick<LocationRuntime, "id" | "locationId">[],
  snapshotLocations: readonly Pick<LocationRuntime, "locationId">[] = [],
): void {
  const fromSnapshot = new Set(snapshotLocations.map((location) => location.locationId));
  const cachedIds = new Map<string, string | undefined>();
  for (const { id, locationId } of cached) {
    if (!id || fromSnapshot.has(locationId)) continue;
    // More than one candidate does not establish the previous identity.
    cachedIds.set(locationId, cachedIds.has(locationId) ? undefined : id);
  }
  const occupied = new Set([...state.locationRuntime.values()].map((location) => location.id));
  for (const { id: locationId } of world.locations) {
    const location = state.locationRuntime.get(locationId);
    const cachedId = cachedIds.get(locationId);
    if (!location || !cachedId || occupied.has(cachedId)) continue;
    occupied.delete(location.id);
    occupied.add(cachedId);
    location.id = cachedId;
  }
}

/** 序列化（快照/导出用） */
export function serializeState(state: GameState): SerializedGameState {
  return {
    characters: [...state.characters.values()].map((c) => deepClone(c)),
    quests: [...state.quests.values()].map((q) => deepClone(q)),
    items: [...state.itemInstances.values()].map((i) => deepClone(i)),
    locations: [...state.locationRuntime.values()].map((l) => deepClone(l)),
    // 动态新增地点随快照持久化（见 SerializedGameState 注释：快照之后的回放不含更早的 LOCATION_ADDED）
    addedLocations: state.dynamicLocations.map((l) => deepClone(l)),
    addedConnections: state.dynamicConnections.map((c) => deepClone(c)),
    addedItems: state.dynamicItems.map((i) => deepClone(i)),
    addedQuests: state.dynamicQuests.map((q) => deepClone(q)),
    party: [...state.party],
    pendingLoot: [...state.pendingLoot.values()].map((drop) => deepClone(drop)),
    combatSession: state.combatSession ? deepClone(state.combatSession) : undefined,
    combatRandomState: state.combatRandomState,
    worldTime: state.worldTime,
    turnCount: state.turnCount,
    lastEventSeq: state.lastEventSeq,
    rulesetVersion: state.rulesetVersion,
    factionRelations: { ...state.factionRelations },
    promises: state.promises.map((p) => deepClone(p)),
    currentEndingId: state.currentEndingId,
    weeklyWeekIndex: state.weeklyWeekIndex,
    genesisSeed: state.genesisSeed,
    environmentConditions: state.environmentConditions ? [...state.environmentConditions] : [],
    activeWars: state.activeWars ? state.activeWars.map((w) => ({ ...w })) : [],
  };
}

/** 反序列化 */
export function deserializeState(serialized: SerializedGameState, world: WorldDefinition, timelineId: TimelineId): GameState {
  const state = createEmptyState(world, timelineId);
  for (const c of serialized.characters) state.characters.set(c.id, deepClone(c));
  for (const q of serialized.quests) state.quests.set(q.id, deepClone(q));
  for (const i of serialized.items) state.itemInstances.set(i.id, deepClone(i));
  // 动态新增地点：叠加回世界（去重：世界文档若已含同 id 则只补叠加层，避免重复地点）
  const addedLocations = serialized.addedLocations ?? [];
  const addedConnections = serialized.addedConnections ?? [];
  if (addedLocations.length > 0 || addedConnections.length > 0) {
    const known = new Set(state.world.locations.map((l) => l.id));
    const knownConnections = new Set(state.world.connections.map((c) => c.id));
    state.world = {
      ...state.world,
      locations: [...state.world.locations, ...addedLocations.filter((l) => !known.has(l.id))],
      connections: [...state.world.connections, ...addedConnections.filter((c) => !knownConnections.has(c.id))],
    };
    state.dynamicLocations = addedLocations;
    state.dynamicConnections = addedConnections;
  }
  state.locationRuntime = new Map(serialized.locations.map((l) => [l.locationId, l]));
  for (const loc of state.world.locations) {
    if (!state.locationRuntime.has(loc.id)) {
      state.locationRuntime.set(loc.id, defaultLocationRuntime(loc, world.id, timelineId));
    }
  }
  // 动态新增物品：叠加回世界（去重：世界文档若已含同 id 则只补叠加层）
  const addedItems = serialized.addedItems ?? [];
  if (addedItems.length > 0) {
    const knownItems = new Set(state.world.items.map((i) => i.id));
    state.world = {
      ...state.world,
      items: [...state.world.items, ...addedItems.filter((i) => !knownItems.has(i.id))],
    };
    state.dynamicItems = addedItems;
  }
  // 动态新增任务：叠加回世界（去重：世界文档若已含同 id 则只补叠加层）
  const addedQuests = serialized.addedQuests ?? [];
  if (addedQuests.length > 0) {
    const knownQuests = new Set(state.world.quests.map((q) => q.id));
    state.world = {
      ...state.world,
      quests: [...state.world.quests, ...addedQuests.filter((q) => !knownQuests.has(q.id))],
    };
    state.dynamicQuests = addedQuests;
  }
  state.party = [...(serialized.party ?? [])];
  for (const drop of serialized.pendingLoot ?? []) {
    if (!isLootDrop(drop) || state.pendingLoot.has(drop.id)) throw new Error("存档中的待领取战利品格式非法或标识重复");
    state.pendingLoot.set(drop.id, deepClone(drop));
  }
  if (serialized.combatSession) {
    state.combatSession = { ...deepClone(serialized.combatSession), worldId: world.id, timelineId };
    state.combatRandomState = serialized.combatRandomState;
  }
  state.factionRelations = { ...serialized.factionRelations };
  state.promises = serialized.promises.map((p) => ({ ...p }));
  state.worldTime = serialized.worldTime;
  state.turnCount = serialized.turnCount;
  state.lastEventSeq = serialized.lastEventSeq;
  state.rulesetVersion = serialized.rulesetVersion;
  state.currentEndingId = serialized.currentEndingId;
  state.weeklyWeekIndex = serialized.weeklyWeekIndex;
  state.genesisSeed = serialized.genesisSeed;
  state.environmentConditions = serialized.environmentConditions ? [...serialized.environmentConditions] : [];
  state.activeWars = serialized.activeWars ? serialized.activeWars.map((w) => ({ ...w })) : [];
  return state;
}

/** 由权威状态构造只读状态门面（供插件/记忆抽取复用） */
export function createStateReader(state: GameState) {
  return {
    getCharacter: (id: string) => state.characters.get(id),
    getQuest: (id: string) => state.quests.get(id),
    listCharacters: () => [...state.characters.values()],
    hasKnowledge: (characterId: string, factId: string) =>
      state.characters.get(characterId)?.knowledge.some((k) => k.factId === factId) ?? false,
    getWorldTime: () => state.worldTime,
    getTurnCount: () => state.turnCount,
    getRulesetVersion: () => state.rulesetVersion,
  };
}

/**
 * 游戏状态深拷贝（保留 Map 结构）。
 * 注意：不能直接用 JSON 往返——Map 会被序列化为普通对象。
 */
export function cloneGameState(state: GameState): GameState {
  return {
    worldId: state.worldId,
    timelineId: state.timelineId,
    // 阶段五长局优化：world 只读结构共享。动态增量由 reducer 结构性赋新对象（如 state.world = { ... }），
    // 避免在长局每回合无谓全量 deepClone 静态世界定义（节省 >80% 克隆耗时与 GC 压力）。
    world: state.world,
    characters: new Map([...state.characters].map(([k, v]) => [k, deepClone(v)])),
    itemInstances: new Map([...state.itemInstances].map(([k, v]) => [k, deepClone(v)])),
    quests: new Map([...state.quests].map(([k, v]) => [k, deepClone(v)])),
    locationRuntime: new Map([...state.locationRuntime].map(([k, v]) => [k, deepClone(v)])),
    dynamicLocations: [...state.dynamicLocations],
    dynamicConnections: [...state.dynamicConnections],
    dynamicItems: [...state.dynamicItems],
    dynamicQuests: [...state.dynamicQuests],
    party: [...state.party],
    pendingLoot: new Map([...state.pendingLoot].map(([id, drop]) => [id, deepClone(drop)])),
    combatSession: state.combatSession ? deepClone(state.combatSession) : undefined,
    combatRandomState: state.combatRandomState,
    factionRelations: { ...state.factionRelations },
    promises: state.promises.map((p) => deepClone(p)),
    worldTime: state.worldTime,
    turnCount: state.turnCount,
    lastEventSeq: state.lastEventSeq,
    rulesetVersion: state.rulesetVersion,
    currentEndingId: state.currentEndingId,
    weeklyWeekIndex: state.weeklyWeekIndex,
    genesisSeed: state.genesisSeed,
    environmentConditions: state.environmentConditions ? [...state.environmentConditions] : [],
    activeWars: state.activeWars ? state.activeWars.map((w) => ({ ...w })) : [],
  };
}

/**
 * 事件归约：把已提交事件应用到状态草稿（原地修改 draft）。
 * 委托至各领域归约器；未登记类型抛错（防止脏数据进入状态）。
 */
export function applyEvent(state: GameState, event: GameEvent): void {
  if (
    applySkillEvent(state, event) ||
    applyLootEvent(state, event) ||
    applyQuestEvent(state, event) ||
    applyInventoryEvent(state, event) ||
    applyCharacterEvent(state, event) ||
    applyCombatEvent(state, event) ||
    applyWorldEvent(state, event)
  ) {
    return;
  }

  // 插件事件类型：由插件提供的归约器处理（阶段 7）。核心未登记 → 拒绝。
  // 缺少插件时（归约器未注册）忽略该事件，实现降级加载。
  if (event.type.startsWith("PLUGIN:")) {
    const reducer = getPluginEventReducer(event.type);
    if (reducer) reducer(state, event);
    return;
  }
  throw new Error(`applyEvents: 未登记的事件类型 ${event.type}`);
}

/** 批量归约（同一行动产生的事件按序应用） */
export function applyEvents(state: GameState, events: GameEvent[]): void {
  for (const event of events) applyEvent(state, event);
}
