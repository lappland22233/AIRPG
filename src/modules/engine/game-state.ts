/**
 * 权威游戏状态（内存态）+ 事件归约器（applyEvents）。
 * 状态只能通过 applyEvents 变更——这是"AI 不得直接改状态"的机制保证。
 */

import { deepClone } from "@/db/clone";
import { uuid } from "@/db/uuid";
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
  ProposedEvent,
  QuestDefinition,
  QuestState,
  RelationshipState,
  WorldDefinition,
  WorldId,
  TimelineId,
} from "@/types";
import type { SerializedGameState } from "@/types/save";
import { createNpcCharacter } from "./character-factory";
import { recalculateCharacter } from "./attribute-calculator";
import { canTransition } from "./quest-transitions";
import { clamp } from "./attribute-calculator";
import { getPluginEventReducer } from "./plugin-reducer-registry";
import { objectivesOf } from "./quest-engine";
import { clampFavorability } from "@/modules/relations/favorability";
import type { LootDrop } from "@/types/loot";
import type { CombatState } from "@/types/combat-session";
import { applySkillEvent } from "./skill-events";
import { applyLootEvent, isLootDrop } from "./loot-events";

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
}

export function createEmptyState(world: WorldDefinition, timelineId: TimelineId): GameState {
  const locationRuntime = new Map<string, LocationRuntime>();
  for (const loc of world.locations) {
    locationRuntime.set(loc.id, {
      id: uuid(),
      worldId: world.id,
      timelineId,
      locationId: loc.id,
      discovered: loc.discoveredByDefault,
      visitedCount: 0,
      occurredEventIds: [],
    });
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
    party: [],
    pendingLoot: new Map(),
    factionRelations,
    promises: [],
    worldTime: world.ruleset.time.startWorldTime,
    turnCount: 0,
    lastEventSeq: 0,
    rulesetVersion: world.ruleset.version,
  };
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
      state.locationRuntime.set(loc.id, {
        id: uuid(),
        worldId: world.id,
        timelineId,
        locationId: loc.id,
        discovered: loc.discoveredByDefault,
        visitedCount: 0,
        occurredEventIds: [],
      });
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

function requireCharacter(state: GameState, id: string): CharacterState {
  const c = state.characters.get(id);
  if (!c) throw new Error(`applyEvents: 角色不存在 ${id}`);
  return c;
}

/** 世界等级上限（规则非法时退化为 1；归约层钳制的唯一口径） */
function levelCapOf(state: GameState): number {
  const raw = Number(state.world.ruleset.formulas.levelCap);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

/**
 * 游戏状态深拷贝（保留 Map 结构）。
 * 注意：不能直接用 JSON 往返——Map 会被序列化为普通对象。
 */
export function cloneGameState(state: GameState): GameState {
  return {
    worldId: state.worldId,
    timelineId: state.timelineId,
    world: deepClone(state.world),
    characters: new Map([...state.characters].map(([k, v]) => [k, deepClone(v)])),
    itemInstances: new Map([...state.itemInstances].map(([k, v]) => [k, deepClone(v)])),
    quests: new Map([...state.quests].map(([k, v]) => [k, deepClone(v)])),
    locationRuntime: new Map([...state.locationRuntime].map(([k, v]) => [k, deepClone(v)])),
    dynamicLocations: deepClone(state.dynamicLocations),
    dynamicConnections: deepClone(state.dynamicConnections),
    dynamicItems: deepClone(state.dynamicItems),
    party: [...state.party],
    pendingLoot: new Map([...state.pendingLoot].map(([id, drop]) => [id, deepClone(drop)])),
    combatSession: state.combatSession ? deepClone(state.combatSession) : undefined,
    combatRandomState: state.combatRandomState,
    factionRelations: { ...state.factionRelations },
    promises: deepClone(state.promises),
    worldTime: state.worldTime,
    turnCount: state.turnCount,
    lastEventSeq: state.lastEventSeq,
    rulesetVersion: state.rulesetVersion,
    currentEndingId: state.currentEndingId,
    weeklyWeekIndex: state.weeklyWeekIndex,
  };
}

function recalc(state: GameState, character: CharacterState): void {
  const itemDefs = new Map(state.world.items.map((i) => [i.id, i]));
  const updated = recalculateCharacter(character, state.world.attributeDefinitions, state.world.ruleset, state.itemInstances, itemDefs);
  state.characters.set(updated.id, updated);
}

/**
 * 事件归约：把已提交事件应用到状态草稿（原地修改 draft）。
 * 每个事件类型一个分支；未登记类型抛错（防止脏数据进入状态）。
 */
export function applyEvent(state: GameState, event: GameEvent): void {
  if (applySkillEvent(state, event) || applyLootEvent(state, event)) return;
  const p = event.payload;
  switch (event.type) {
    case "NPC_ADDED": {
      // AI 即兴新增角色（auto 层级）：幂等（同 id 已存在则忽略），角色由工厂按世界属性生成，
      // 个性提示词随角色快照保存（进提示词，长篇里人格一致）
      const newId = String(p.newNpcId);
      if (!newId || state.characters.has(newId)) break;
      const locationId = String(p.locationId);
      if (!state.world.locations.some((l) => l.id === locationId)) break;
      const levelRaw = Number(p.level);
      const npc = createNpcCharacter(state.world, state.timelineId, {
        id: newId,
        name: String(p.name),
        description: String(p.description ?? ""),
        personality: String(p.personality ?? "") || undefined,
        locationId,
        level: Number.isFinite(levelRaw) ? Math.min(levelCapOf(state), Math.max(1, Math.floor(levelRaw))) : 1,
        factionId: String(p.factionId ?? "") || undefined,
      });
      state.characters.set(npc.id, npc);
      if (p.isCompanion === true) state.party = [...state.party, npc.id];
      break;
    }
    case "ITEM_ADDED": {
      // AI 即兴新增物品定义（auto 层级）：幂等；与 world 双写 + 叠加层随快照持久化
      const itemId = String(p.itemId);
      if (!itemId || state.world.items.some((i) => i.id === itemId)) break;
      const rarityRaw = String(p.rarity ?? "common");
      const rarity = (["common", "uncommon", "rare", "epic", "legendary", "unique"] as const).includes(
        rarityRaw as never,
      )
        ? (rarityRaw as ItemDefinition["rarity"])
        : "common";
      const item: ItemDefinition = {
        id: itemId,
        name: String(p.name),
        category: String(p.category ?? "杂物"),
        description: String(p.description ?? ""),
        rarity,
        weight: 0.5,
        maxStack: p.consumable === true ? 20 : 99,
        currencyId: state.world.currencies[0]?.id ?? "gold",
        unique: false,
        tradeable: true,
        droppable: true,
        consumable: p.consumable === true,
      };
      state.world = { ...state.world, items: [...state.world.items, item] };
      state.dynamicItems = [...state.dynamicItems, item];
      break;
    }
    case "COMPANION_RECRUITED": {
      const companion = state.characters.get(String(p.characterId));
      if (!companion || !companion.alive) break;
      if (!state.party.includes(companion.id)) state.party = [...state.party, companion.id];
      break;
    }
    case "COMPANION_DISMISSED": {
      const id = String(p.characterId);
      if (state.party.includes(id)) state.party = state.party.filter((memberId) => memberId !== id);
      break;
    }
    case "COMPANION_SUMMONED": {
      // 召唤 = 把队友带到玩家身边（地点对齐）；时间推进由行动层另行发出 WORLD_TIME_ADVANCED，
      // 归约器只做确定性的事实变更，保证重放一致
      const companion = state.characters.get(String(p.characterId));
      const player = [...state.characters.values()].find((c) => c.kind === "player");
      if (!companion || !companion.alive || !player) break;
      companion.locationId = player.locationId;
      const runtime = state.locationRuntime.get(companion.locationId);
      if (runtime) runtime.visitedCount += 1;
      break;
    }
    case "PRIVATE_SCENE_ENTERED": {
      const player = event.actorId ? state.characters.get(event.actorId) : undefined;
      const npc = state.characters.get(String(p.participantId));
      const originId = String(p.fromLocationId);
      const id = String(p.newLocationId);
      const origin = state.world.locations.find((location) => location.id === originId);
      if (!player || player.kind !== "player" || !npc || npc.kind !== "npc" || !origin || state.world.locations.some((location) => location.id === id)) break;
      // Moving directly from one private room to another also ends the first
      // room's privacy; revisiting it must not silently reactivate that scene.
      if (origin.privateScene) {
        const { privateScene: _ended, ...openOrigin } = origin;
        state.world = { ...state.world, locations: state.world.locations.map((location) => location.id === originId ? openOrigin : location) };
        state.dynamicLocations = state.dynamicLocations.map((location) => location.id === originId ? openOrigin : location);
      }
      const location: LocationDefinition = {
        id, name: String(p.name), description: `${origin.name}附近的一处小场所。`, type: "interior",
        dangerLevel: origin.dangerLevel, discoveredByDefault: true,
        privateScene: { originId, participantIds: [player.id, npc.id] },
      };
      const connection: LocationConnection = { id: `conn-${originId}-${id}`, fromId: originId, toId: id, travelMinutes: 1, bidirectional: true };
      state.world = { ...state.world, locations: [...state.world.locations, location], connections: [...state.world.connections, connection] };
      state.dynamicLocations = [...state.dynamicLocations, location];
      state.dynamicConnections = [...state.dynamicConnections, connection];
      state.locationRuntime.set(id, { id: uuid(), worldId: state.worldId, timelineId: state.timelineId, locationId: id,
        discovered: true, visitedCount: 1, lastVisitedAt: state.worldTime, occurredEventIds: [event.id] });
      player.locationId = id;
      npc.locationId = id;
      break;
    }
    case "NPC_MOVED": {
      const npc = state.characters.get(String(p.characterId));
      if (!npc || npc.kind !== "npc" || !npc.alive) break;
      npc.locationId = String(p.toLocationId);
      const runtime = state.locationRuntime.get(npc.locationId);
      if (runtime) {
        runtime.visitedCount += 1;
        runtime.lastVisitedAt = state.worldTime;
        runtime.occurredEventIds.push(event.id);
      }
      break;
    }
    case "LOCATION_ADDED": {
      // AI 随剧情新增地点（auto 层级）。归约是**幂等**的：同 id 已存在则整体忽略
      // ——重放/快照叠加都会再次遇到同一事件，重复 push 会造成地点重复与连接翻倍。
      const newLocationId = String(p.newLocationId);
      if (!newLocationId || state.world.locations.some((l) => l.id === newLocationId)) break;
      const fromLocationId = String(p.fromLocationId);
      if (!fromLocationId || !state.world.locations.some((l) => l.id === fromLocationId)) break;

      const dangerRaw = Number(p.dangerLevel);
      const location: LocationDefinition = {
        id: newLocationId,
        name: String(p.name),
        description: String(p.description),
        type: (String(p.type) as LocationDefinition["type"]) ?? "special",
        dangerLevel: Number.isFinite(dangerRaw) ? Math.min(10, Math.max(0, Math.floor(dangerRaw))) : 1,
        // 由剧情「走到/听说」而产生的地点，视为已发现（否则地图上永远未探索）
        discoveredByDefault: true,
      };
      const minutesRaw = Number(p.travelMinutes);
      const connection: LocationConnection = {
        id: `conn-${fromLocationId}-${newLocationId}`,
        fromId: fromLocationId,
        toId: newLocationId,
        travelMinutes: Number.isFinite(minutesRaw) ? Math.min(1440, Math.max(1, Math.floor(minutesRaw))) : 15,
        bidirectional: p.bidirectional !== false,
      };

      // 双写：world（既有查询零改造）+ 叠加层（随快照/导出持久化）
      state.world = {
        ...state.world,
        locations: [...state.world.locations, location],
        connections: [...state.world.connections, connection],
      };
      state.dynamicLocations = [...state.dynamicLocations, location];
      state.dynamicConnections = [...state.dynamicConnections, connection];
      state.locationRuntime.set(location.id, {
        id: uuid(),
        worldId: state.worldId,
        timelineId: state.timelineId,
        locationId: location.id,
        discovered: true,
        visitedCount: 0,
        occurredEventIds: [],
      });
      break;
    }
    case "PLAYER_MOVED": {
      const c = requireCharacter(state, String(event.actorId));
      const to = String(p.toLocationId);
      // Leaving ends privacy permanently; future visits to the room are ordinary.
      if (c.kind === "player" && c.locationId !== to) {
        const roomId = c.locationId;
        const current = state.world.locations.find((location) => location.id === roomId);
        if (current?.privateScene) {
          const { privateScene: _ended, ...openLocation } = current;
          state.world = { ...state.world, locations: state.world.locations.map((location) => location.id === roomId ? openLocation : location) };
          state.dynamicLocations = state.dynamicLocations.map((location) => location.id === roomId ? openLocation : location);
        }
      }
      c.locationId = to;
      const runtime = state.locationRuntime.get(to);
      if (runtime) {
        runtime.discovered = true;
        runtime.visitedCount += 1;
        runtime.lastVisitedAt = state.worldTime;
        runtime.occurredEventIds.push(event.id);
      }
      // 队伍跟随：玩家移动时队伍成员同行（归约期同步 = 确定性重放一致；
      // 不为每个队友单独写事件以免日志膨胀——队伍成员集合本身也在事件日志里，
      // 因此「谁在哪」仍可由重放完全重建）。
      if (c.kind === "player") {
        const followers = Array.isArray(p.followPartyIds) ? p.followPartyIds.map(String).filter((id) => state.party.includes(id)) : state.party;
        for (const memberId of followers) {
          const member = state.characters.get(memberId);
          if (member && member.alive) member.locationId = to;
        }
      }
      break;
    }
    case "ITEM_ACQUIRED": {
      const ownerId = event.actorId;
      if (!ownerId) break;
      const c = requireCharacter(state, ownerId);
      const itemId = String(p.itemId);
      const quantity = Number(p.quantity);
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) throw new Error("applyEvents: 物品数量必须为 1 到 10000 的整数");
      const def = state.world.items.find((i) => i.id === itemId);
      const maxStack = def?.maxStack ?? 99;
      const instanceId = String(p.instanceId ?? uuid());
      if (typeof p.transferFrom === "string") {
        const instance = state.itemInstances.get(instanceId);
        if (quantity !== 1 || !instance || instance.itemId !== itemId || instance.ownerId !== null) throw new Error("applyEvents: 转移物品实例不存在或不匹配");
        instance.ownerId = ownerId;
        instance.history.push({ eventId: event.id, note: `从 ${p.transferFrom} 接收`, at: state.worldTime });
        c.inventory.push({ itemId, instanceId, quantity: 1, ...(instance.durability === undefined ? {} : { durability: instance.durability }) });
        break;
      }
      const stackable = !def?.unique && maxStack > 1;
      if (stackable) {
        let remaining = quantity;
        for (const slot of c.inventory) {
          if (slot.itemId !== itemId || slot.instanceId || slot.quantity >= maxStack) continue;
          const added = Math.min(remaining, maxStack - slot.quantity);
          slot.quantity += added;
          remaining -= added;
          if (remaining <= 0) break;
        }
        while (remaining > 0) {
          const added = Math.min(remaining, maxStack);
          c.inventory.push({ itemId, quantity: added });
          remaining -= added;
        }
      } else {
        // One independently equippable instance per non-stackable item. The first ID
        // remains the one recorded in the event; subsequent IDs are replay-stable.
        for (let i = 0; i < quantity; i++) {
          const id = i === 0 ? instanceId : `${instanceId}:item:${i}`;
          c.inventory.push({ itemId, instanceId: id, quantity: 1 });
          state.itemInstances.set(id, { id, itemId, worldId: state.worldId, timelineId: state.timelineId,
            ownerId, quantity: 1, sourceEventId: event.id, acquiredAt: state.worldTime,
            history: [{ eventId: event.id, note: "获得", at: state.worldTime }] });
        }
      }
      // 始终登记实例记录（装备卸下、唯一物品追踪依赖它）
      if (!stackable) break;
      const inst = state.itemInstances.get(instanceId);
      if (inst) {
        inst.quantity += quantity;
        inst.history.push({ eventId: event.id, note: "追加", at: state.worldTime });
      } else {
        state.itemInstances.set(instanceId, {
          id: instanceId,
          itemId,
          worldId: state.worldId,
          timelineId: state.timelineId,
          ownerId,
          quantity,
          sourceEventId: event.id,
          acquiredAt: state.worldTime,
          history: [{ eventId: event.id, note: "获得", at: state.worldTime }],
        });
      }
      break;
    }
    case "ITEM_REMOVED":
    case "ITEM_CONSUMED": {
      const ownerId = event.actorId;
      if (!ownerId) break;
      const c = requireCharacter(state, ownerId);
      const itemId = String(p.itemId);
      const quantity = Number(p.quantity ?? 1);
      if (typeof p.transferTo === "string") {
        const instanceId = String(p.instanceId ?? "");
        if (!instanceId || quantity !== 1 || !state.characters.has(p.transferTo)) throw new Error("applyEvents: 物品转移参数非法");
        let slotIndex = c.inventory.findIndex((slot) => slot.itemId === itemId && slot.instanceId === instanceId && slot.quantity === 1);
        if (slotIndex < 0 && !state.itemInstances.has(instanceId)) slotIndex = c.inventory.findIndex((slot) => slot.itemId === itemId && !slot.instanceId && slot.quantity === 1);
        if (slotIndex < 0) throw new Error(`applyEvents: 转移物品不在背包中 ${itemId}`);
        const [slot] = c.inventory.splice(slotIndex, 1);
        let instance = state.itemInstances.get(instanceId);
        if (instance && (instance.ownerId !== ownerId || instance.itemId !== itemId || instance.quantity !== 1)) throw new Error("applyEvents: 转移物品实例与持有者不匹配");
        if (!instance) {
          instance = { id: instanceId, itemId, worldId: state.worldId, timelineId: state.timelineId, ownerId,
            quantity: 1, sourceEventId: event.id, acquiredAt: state.worldTime,
            history: [{ eventId: event.id, note: "旧库存实例化", at: state.worldTime }] };
          state.itemInstances.set(instanceId, instance);
        }
        if (instance.durability === undefined && slot.durability !== undefined) instance.durability = slot.durability;
        instance.ownerId = null;
        instance.history.push({ eventId: event.id, note: `转交 ${p.transferTo}`, at: state.worldTime });
        break;
      }
      let remaining = quantity;
      let stackedRemoved = 0;
      for (let i = c.inventory.length - 1; i >= 0 && remaining > 0; i--) {
        const slot = c.inventory[i];
        if (slot.itemId !== itemId) continue;
        const take = Math.min(slot.quantity, remaining);
        slot.quantity -= take;
        remaining -= take;
        if (!slot.instanceId) stackedRemoved += take;
        else {
          const instance = state.itemInstances.get(slot.instanceId);
          if (instance) {
            instance.quantity -= take;
            if (instance.quantity <= 0) state.itemInstances.delete(instance.id);
          }
        }
        if (slot.quantity <= 0) {
          c.inventory.splice(i, 1);
        }
      }
      if (remaining > 0) throw new Error(`applyEvents: 物品数量不足 ${itemId}`);
      // 同步递减实例记录（按 itemId 找最后登记的实例）
      let toDecrement = stackedRemoved;
      const instanceSlots = new Set(c.inventory.map((s) => s.instanceId).filter(Boolean));
      const equipped = new Set(Object.values(c.equipment).filter(Boolean));
      const instances = [...state.itemInstances.values()].filter((i) => i.itemId === itemId && i.ownerId === ownerId && !instanceSlots.has(i.id) && !equipped.has(i.id));
      for (let i = instances.length - 1; i >= 0 && toDecrement > 0; i--) {
        const inst = instances[i];
        const take = Math.min(inst.quantity, toDecrement);
        inst.quantity -= take;
        toDecrement -= take;
        if (inst.quantity <= 0) state.itemInstances.delete(inst.id);
      }
      break;
    }
    case "ITEM_EQUIPPED": {
      const c = requireCharacter(state, String(event.actorId));
      const instanceId = String(p.instanceId);
      const slot = String(p.slot);
      const previous = c.equipment[slot];
      if (previous) c.inventory.push({ itemId: String(p.itemId), instanceId: previous, quantity: 1 });
      if (!state.itemInstances.has(instanceId)) {
        // Initial and legacy inventories may contain an equipment stack without
        // instance IDs. Materialize exactly one item using the event's stable ID.
        const itemId = String(p.itemId);
        const stack = c.inventory.find((s) => s.itemId === itemId && !s.instanceId && s.quantity > 0);
        if (!stack) throw new Error(`applyEvents: 装备不在背包中 ${itemId}`);
        stack.quantity -= 1;
        if (stack.quantity === 0) c.inventory.splice(c.inventory.indexOf(stack), 1);
        const assigned = new Set([...c.inventory.map((s) => s.instanceId), ...Object.values(c.equipment)]);
        const tracked = [...state.itemInstances.values()].find((i) => i.itemId === itemId && i.ownerId === c.id && i.quantity > 0 && !assigned.has(i.id));
        if (tracked) {
          tracked.quantity -= 1;
          if (tracked.quantity === 0) state.itemInstances.delete(tracked.id);
        }
        state.itemInstances.set(instanceId, { id: instanceId, itemId, worldId: state.worldId,
          timelineId: state.timelineId, ownerId: c.id, quantity: 1, sourceEventId: event.id,
          acquiredAt: state.worldTime, history: [{ eventId: event.id, note: "装备", at: state.worldTime }] });
      }
      c.equipment[slot] = instanceId;
      c.inventory = c.inventory.filter((s) => s.instanceId !== instanceId);
      recalc(state, c);
      break;
    }
    case "ITEM_UNEQUIPPED": {
      const c = requireCharacter(state, String(event.actorId));
      const instanceId = String(p.instanceId);
      const slot = String(p.slot);
      // 防御纵深（P1-1）：只有「该槽位确实装备着这个实例」才回收进背包，
      // 否则一次伪造的卸装事件就能凭空造物（AI 路径另有类型守卫，这里是最后一道闸）
      if (c.equipment[slot] === instanceId) {
        c.equipment[slot] = null;
        c.inventory.push({ itemId: String(p.itemId), instanceId, quantity: 1 });
      } else {
        console.warn(`[worldloom] 忽略无效的卸装事件：槽位 ${slot} 未装备实例 ${instanceId}`);
      }
      recalc(state, c);
      break;
    }
    case "GOLD_CHANGED": {
      const c = requireCharacter(state, String(event.actorId));
      const currencyId = String(p.currencyId);
      const delta = Number(p.delta);
      const before = c.currencies[currencyId] ?? 0;
      const after = before + delta;
      if (after < 0) throw new Error(`applyEvents: 货币不足 ${currencyId}`);
      c.currencies[currencyId] = after;
      break;
    }
    case "DAMAGE_APPLIED": {
      const c = requireCharacter(state, String(p.targetId));
      const amount = Math.max(0, Math.floor(Number(p.amount)));
      c.hp = clamp(c.hp - amount, 0, c.maxHp);
      if (c.hp <= 0 && c.alive) {
        if (p.defeatMode === "incapacitated") {
          c.actionState = "incapacitated";
        } else {
          // 历史事件无 defeatMode，继续保留当时的死亡事实。
          c.alive = false;
          c.actionState = "dead";
          c.deathInfo = { cause: String(p.damageType ?? "伤害"), occurredAt: state.worldTime, eventId: event.id };
        }
      }
      break;
    }
    case "CHARACTER_HEALED": {
      const c = requireCharacter(state, String(p.targetId));
      c.hp = clamp(c.hp + Math.max(0, Math.floor(Number(p.amount))), 0, c.maxHp);
      if (c.alive && c.hp > 0 && c.actionState === "incapacitated") c.actionState = "idle";
      break;
    }
    case "RESOURCE_RESTORED": {
      const c = requireCharacter(state, String(p.targetId));
      const resource = String(p.resource);
      const amount = Math.max(0, Math.floor(Number(p.amount)));
      if (resource === "mp") c.mp = clamp(c.mp + amount, 0, c.maxMp);
      else if (resource === "stamina") c.stamina = clamp(c.stamina + amount, 0, c.maxStamina);
      break;
    }
    case "CHARACTER_DIED": {
      const c = requireCharacter(state, String(p.characterId));
      c.alive = false;
      c.actionState = "dead";
      c.hp = 0;
      c.deathInfo = { cause: String(p.cause), occurredAt: state.worldTime, eventId: event.id };
      break;
    }
    case "CHARACTER_INCAPACITATED": {
      const c = requireCharacter(state, String(p.characterId));
      if (c.alive) {
        c.hp = 0;
        c.actionState = "incapacitated";
      }
      break;
    }
    case "CHARACTER_RECOVERED": {
      const c = requireCharacter(state, String(p.characterId));
      if (c.alive && c.actionState === "incapacitated") {
        c.hp = Math.min(c.maxHp, Math.max(1, Math.floor(Number(p.hp ?? 1))));
        c.actionState = "idle";
      }
      break;
    }
    case "STATUS_EFFECT_ADDED": {
      const c = requireCharacter(state, String(p.characterId));
      c.statusEffects.push({
        effectId: String(p.effectId),
        sourceEventId: event.id,
        remainingTurns: p.remainingTurns === undefined ? undefined : Number(p.remainingTurns),
      });
      break;
    }
    case "STATUS_EFFECT_REMOVED": {
      const c = requireCharacter(state, String(p.characterId));
      c.statusEffects = c.statusEffects.filter((e) => e.effectId !== String(p.effectId));
      break;
    }
    case "EXPERIENCE_GAINED": {
      const c = requireCharacter(state, String(p.characterId));
      c.experience += Math.max(0, Math.floor(Number(p.amount)));
      break;
    }
    case "LEVEL_UP": {
      const c = requireCharacter(state, String(p.characterId));
      // 防御纵深（P2-17）：等级钳制到 [1, ruleset.formulas.levelCap]，不信任上游校验
      const cap = levelCapOf(state);
      const toLevel = Math.floor(Number(p.toLevel));
      c.level = Number.isFinite(toLevel) ? Math.min(cap, Math.max(1, toLevel)) : c.level;
      recalc(state, c);
      c.hp = c.maxHp;
      break;
    }
    case "NPC_LEARNED_FACT": {
      const c = requireCharacter(state, String(p.npcId));
      const factId = String(p.factId);
      const sourceEventId = String(p.sourceEventId ?? "");
      // 防御纵深（P2-7）：无来源的知识不得入库（知识必须可追溯到事件）
      if (!sourceEventId) {
        console.warn(`[worldloom] 忽略无来源事件的知识注入：${c.name} ← ${factId}`);
        break;
      }
      if (!c.knowledge.some((k) => k.factId === factId)) {
        c.knowledge.push({
          factId,
          sourceEventId: String(p.sourceEventId),
          knowledgeKind: (p.knowledgeKind as "certain" | "belief" | "rumor" | "speculation") ?? "certain",
          learnedAt: state.worldTime,
        });
      }
      break;
    }
    case "RELATION_CHANGED": {
      const c = requireCharacter(state, String(p.subjectId));
      const targetId = String(p.targetId);
      const dimension = String(p.dimension) as "trust" | "hostility" | "respect" | "affection";
      const rel = c.relationships[targetId] ?? {
        dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
        updatedAt: state.worldTime,
        sourceEventIds: [],
      };
      rel.dimensions[dimension] = clamp(rel.dimensions[dimension] + Number(p.delta), -100, 100);
      rel.updatedAt = state.worldTime;
      rel.sourceEventIds.push(event.id);
      c.relationships[targetId] = rel;
      break;
    }
    case "FAVORABILITY_CHANGED": {
      // 好感度（NPC → 玩家）：subjectId = 持有关系的 NPC，targetId = 玩家，
      // 写入 npc.relationships[playerId].favorability（旧存档缺字段按 0 起累加）。
      // clampFavorability 保证 -100..100 与整数化；valueAfter 仅作对账参考——
      // 若与归约结果不一致不报错，以归约结果（clamp 后的实际值）为准。
      const c = requireCharacter(state, String(p.subjectId));
      const targetId = String(p.targetId);
      const rel: RelationshipState = c.relationships[targetId] ?? {
        dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
        updatedAt: state.worldTime,
        sourceEventIds: [],
      };
      rel.favorability = clampFavorability((rel.favorability ?? 0) + Number(p.delta));
      rel.updatedAt = state.worldTime;
      rel.sourceEventIds.push(event.id);
      c.relationships[targetId] = rel;
      break;
    }
    case "FACTION_REPUTATION_CHANGED": {
      const factionId = String(p.factionId);
      const before = state.factionRelations[factionId] ?? 0;
      state.factionRelations[factionId] = clamp(before + Number(p.delta), -100, 100);
      break;
    }
    case "WORLD_TIME_ADVANCED": {
      // 防御纵深：时间只能向前推进（单调不回退），且拒绝非有限数（NaN 会污染整个时钟与定时事件）
      const to = Math.floor(Number(p.to));
      if (Number.isFinite(to)) state.worldTime = Math.max(state.worldTime, to);
      break;
    }
    case "QUEST_ACCEPTED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        if (!canTransition(quest.status, "active")) {
          throw new Error(`applyEvents: 任务状态不允许接受 ${quest.status}`);
        }
        // from 取真实前态（重复任务可从 completed 重新激活，不能一律写成 available）
        const from = quest.status;
        if (from === "completed" && p.restarted === true) {
          quest.stage = 0;
          quest.objectives = quest.objectives.map((objective) => ({ ...objective, current: 0, completed: false }));
          quest.completedAt = undefined;
          quest.rewardsClaimed = false;
          quest.repeatCount += 1;
        } else if (from === "completed" && (p.acceptedAtTurn !== undefined || p.restarted !== undefined)) {
          // 新事件由宿主冻结是否允许重复；旧事件继续按旧语义重放。
          throw new Error("applyEvents: 任务不可重复接受");
        }
        quest.status = "active";
        quest.acceptedAtTurn = typeof p.acceptedAtTurn === "number" ? p.acceptedAtTurn : undefined;
        quest.expiresAtTurn = typeof p.expiresAtTurn === "number" ? p.expiresAtTurn : undefined;
        quest.updatedAt = state.worldTime;
        quest.history.push({ from, to: "active", at: state.worldTime, eventId: event.id });
      }
      break;
    }
    case "QUEST_UNLOCKED": {
      // 前置任务完成 → locked 解锁为 available（由任务派生发出，不再依赖推导期直接改状态）
      const quest = state.quests.get(String(p.questId));
      if (quest && canTransition(quest.status, "available")) {
        const from = quest.status;
        quest.status = "available";
        quest.updatedAt = state.worldTime;
        quest.history.push({
          from,
          to: "available",
          at: state.worldTime,
          eventId: event.id,
          note: "前置任务完成，任务解锁",
        });
      }
      break;
    }
    case "QUEST_STAGE_CHANGED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        // P2-2：阶段推进不是状态变迁——记录真实阶段跨度（fromStage/toStage），
        // 而不是 push 一条 from/to 都是 "active" 的伪状态历史
        const fromStage = quest.stage;
        const toStage = Number(p.toStage);
        quest.stage = toStage;
        quest.updatedAt = state.worldTime;
        quest.history.push({
          from: quest.status,
          to: quest.status,
          fromStage,
          toStage,
          at: state.worldTime,
          eventId: event.id,
          note: `阶段 ${fromStage} → ${toStage}`,
        });
      }
      break;
    }
    case "QUEST_OBJECTIVE_PROGRESS": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        const obj = quest.objectives.find((o) => o.objectiveId === String(p.objectiveId));
        if (obj) {
          obj.current = Number(p.current);
          obj.completed = obj.current >= obj.required;
        }
      }
      break;
    }
    case "QUEST_COMPLETED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        quest.status = "completed";
        quest.completedAt = state.worldTime;
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: "active", to: "completed", at: state.worldTime, eventId: event.id });
      }
      break;
    }
    case "QUEST_FAILED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        quest.status = "failed";
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: "active", to: "failed", at: state.worldTime, eventId: event.id, note: String(p.reason ?? "") });
      }
      break;
    }
    case "QUEST_ABANDONED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        quest.status = "abandoned";
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: "active", to: "abandoned", at: state.worldTime, eventId: event.id });
      }
      break;
    }
    case "WEEKLY_QUEST_ASSIGNED": {
      // 周任务生成即 active（available 只能迁移到 active/locked）；
      // 定义快照随事件载荷固化进 weeklyDefinition（快照不含 world，不能依赖 world.quests）
      const definition = p.definition as unknown as QuestDefinition;
      const questId = String(p.questId);
      const at = state.worldTime;
      state.quests.set(questId, {
        id: questId,
        definitionId: definition.id,
        worldId: state.worldId,
        timelineId: state.timelineId,
        title: definition.title,
        type: "weekly",
        status: "active",
        stage: 0,
        objectives: objectivesOf(definition).map((o) => ({
          objectiveId: o.objectiveId,
          description: o.description,
          type: o.type,
          targetId: o.targetId,
          required: o.required,
          current: 0,
          completed: false,
          dynamicRule: o.dynamicRule,
        })),
        createdAt: at,
        updatedAt: at,
        history: [{ from: null, to: "active", at, eventId: event.id, note: "周任务自动接取" }],
        relatedCharacters: [...definition.relatedCharacters],
        relatedLocations: [...definition.relatedLocations],
        repeatCount: 0,
        rewardsClaimed: false,
        weekIndex: Number(p.weekIndex),
        expiresAtWorldTime: Number(p.expiresAtWorldTime),
        weeklyDefinition: definition,
      });
      break;
    }
    case "WEEKLY_QUEST_EXPIRED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        if (!canTransition(quest.status, "abandoned")) {
          throw new Error(`applyEvents: 任务状态不允许作废 ${quest.status}`);
        }
        const from = quest.status;
        quest.status = "abandoned";
        quest.updatedAt = state.worldTime;
        quest.history.push({
          from,
          to: "abandoned",
          at: state.worldTime,
          eventId: event.id,
          note: "weekly_expired｜周任务到期作废（不惩罚）",
        });
      }
      break;
    }
    case "WEEKLY_QUESTS_ROLLED": {
      state.weeklyWeekIndex = Number(p.weekIndex);
      break;
    }
    case "PROMISE_MADE": {
      state.promises.push({
        id: String(p.promiseId),
        npcId: String(p.npcId),
        description: String(p.description),
        madeAt: state.worldTime,
        dueBy: p.dueBy === undefined ? undefined : Number(p.dueBy),
        // 可编程完成条件：引擎据此自动判定（无条件的承诺不接受，见 trade-service）
        trigger:
          p.triggerKind === "reach" || p.triggerKind === "talk" || p.triggerKind === "kill" || p.triggerKind === "collect"
            ? {
                kind: p.triggerKind,
                targetId: p.triggerTargetId === undefined ? undefined : String(p.triggerTargetId),
                required: p.triggerRequired === undefined ? undefined : Math.max(1, Math.floor(Number(p.triggerRequired))),
              }
            : undefined,
        // 事成后交付的报酬（交易约定）：完成承诺时由引擎发放
        rewardGold: p.rewardGold === undefined ? undefined : Math.max(0, Math.floor(Number(p.rewardGold))),
        rewardItems: Array.isArray(p.rewardItems)
          ? (p.rewardItems as Array<{ itemId?: string; quantity?: number }>)
              .filter((item) => !!item?.itemId)
              .map((item) => ({ itemId: String(item.itemId), quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)) }))
          : undefined,
        status: "pending",
        sourceEventId: event.id,
        importance: "S",
      });
      break;
    }
    case "PROMISE_FULFILLED":
    case "PROMISE_BROKEN": {
      const promise = state.promises.find((x) => x.id === String(p.promiseId));
      if (promise) promise.status = event.type === "PROMISE_FULFILLED" ? "fulfilled" : "broken";
      break;
    }
    case "PLAYER_INTENT_DECLARED":
    case "CHARACTER_TALKED":
      // 无状态变化（叙事类事件；任务目标推导见 quest-engine）
      break;
    case "CHARACTER_SPAWNED": {
      // 角色进入世界：载荷携带完整角色状态快照（创建时机只有一次）
      const spawned = deepClone(p.character) as unknown as CharacterState;
      if (spawned?.id) {
        spawned.timelineId = state.timelineId;
        state.characters.set(spawned.id, spawned);
      }
      break;
    }
    case "COMBAT_STARTED":
    case "COMBAT_ACTION_TAKEN":
      // 战斗生命周期与行动记录（战斗会话状态由 runtime 维护，权威事实以事件为准）
      break;
    case "COMBAT_SESSION_UPDATED": {
      const session = p.session as CombatState | undefined;
      if (session) state.combatSession = { ...deepClone(session), worldId: state.worldId, timelineId: state.timelineId };
      state.combatRandomState = Number(p.randomState);
      break;
    }
    case "COMBAT_ENDED": {
      if (state.combatSession && state.combatSession.id === p.combatId) state.combatSession.status = p.outcome as CombatState["status"];
      break;
    }
    case "CHARACTER_REVIVED": {
      // 复活：仅规则允许时产生（事件为 restricted 级）
      const c = requireCharacter(state, String(p.characterId));
      c.alive = true;
      c.actionState = "idle";
      c.hp = c.maxHp;
      c.deathInfo = undefined;
      break;
    }
    case "RULESET_CHANGED": {
      state.rulesetVersion = Number(p.toVersion);
      break;
    }
    case "ENDING_TRIGGERED": {
      state.currentEndingId = String(p.endingId);
      break;
    }
    default:
      // 插件事件类型：由插件提供的归约器处理（阶段 7）。核心未登记 → 拒绝。
      // 缺少插件时（归约器未注册）忽略该事件，实现降级加载。
      if (event.type.startsWith("PLUGIN:")) {
        const reducer = getPluginEventReducer(event.type);
        if (reducer) reducer(state, event);
        break;
      }
      throw new Error(`applyEvents: 未登记的事件类型 ${event.type}`);
  }
}

/** 批量归约（同一行动产生的事件按序应用） */
export function applyEvents(state: GameState, events: GameEvent[]): void {
  for (const event of events) applyEvent(state, event);
}
