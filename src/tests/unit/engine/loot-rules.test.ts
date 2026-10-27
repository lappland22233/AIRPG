import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { applyEvent, cloneGameState, createEmptyState, deserializeState, serializeState, type GameState } from "@/modules/engine/game-state";
import { applyLootEvent, isLootDrop, LOOT_EVENT_TYPES } from "@/modules/engine/loot-events";
import { buildLootEvents, buildResolveLootEvents } from "@/modules/engine/loot-engine";
import { validateAgainstSchema } from "@/modules/engine/schema-validator";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import type { CharacterState, GameEvent, ProposedEvent } from "@/types";
import type { LootDrop } from "@/types/loot";

let state: GameState;
let player: CharacterState;
let npc: CharacterState;
let goldId: string;
let potionId: string;
let secondItemId: string;

function apply(events: ProposedEvent[]): void {
  for (const proposed of events) {
    const event: GameEvent = {
      ...proposed, id: uuid(), seq: state.lastEventSeq + 1, targetIds: proposed.targetIds ?? [],
      timelineId: state.timelineId, turnId: "loot-test", sourceActionId: "loot-test", occurredAt: state.worldTime,
      rulesetVersion: 1,
    };
    if (!applyLootEvent(state, event)) applyEvent(state, event);
    state.lastEventSeq += 1;
  }
}

function drop(mode: "prompt" | "manual" = "manual"): LootDrop {
  state.world.ruleset.combat.lootRules = mode;
  apply(buildLootEvents(state, npc.id, player.id, "battle-1"));
  return [...state.pendingLoot.values()][0];
}

describe("战利品三模式与领取", () => {
  beforeEach(() => {
    const world = buildGrayHarborWorld();
    state = createEmptyState(world, "loot-test");
    // 待领取状态由 runtime 随权威状态初始化； fixture 也显式构造空集合。
    state.pendingLoot = new Map();
    player = createPlayerCharacter(world, { name: "领取者" });
    npc = createNpcCharacter(world, state.timelineId, { name: "对手", locationId: player.locationId });
    state.characters.set(player.id, player);
    state.characters.set(npc.id, npc);
    goldId = world.currencies[0].id;
    potionId = world.items.find((item) => item.name === "治疗药水")!.id;
    secondItemId = world.items.find((item) => item.id !== potionId)!.id;
    npc.currencies = { [goldId]: 20, "other-currency": 7 };
    npc.inventory = [{ itemId: potionId, quantity: 2 }, { itemId: secondItemId, quantity: 1 }];
  });

  it("auto 立即入包且扣除来源，不产生待领取包", () => {
    state.world.ruleset.combat.lootRules = "auto";
    const events = buildLootEvents(state, npc.id, player.id, "battle-1");
    expect(events.some((event) => event.type === "LOOT_DROPPED")).toBe(false);
    apply(events);
    expect(player.currencies[goldId]).toBe(20);
    expect(player.inventory.find((slot) => slot.itemId === potionId)?.quantity).toBe(2);
    expect(npc.currencies[goldId]).toBe(0);
    expect(npc.inventory).toHaveLength(0);
    expect(state.pendingLoot.size).toBe(0);
  });

  it("prompt 在领取前只扣来源，奖励数量和掉落ID在胜利时冻结", () => {
    const pending = drop("prompt");
    expect(pending.id).toBe(`loot-battle-1-${npc.id}`);
    expect(player.inventory).toHaveLength(0);
    expect(player.currencies[goldId] ?? 0).toBe(0);
    expect(npc.inventory).toHaveLength(0);
    expect(npc.currencies[goldId]).toBe(0);
    npc.relationships[player.id] = {
      dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 }, favorability: 100,
      updatedAt: 0, sourceEventIds: [],
    };
    expect(() => buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", itemIds: [pending.items[0].id] })).toThrow(/整包/);
    apply(buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", all: true }));
    expect(player.currencies[goldId]).toBe(20);
    expect(player.inventory.find((slot) => slot.itemId === potionId)?.quantity).toBe(2);
    expect(state.pendingLoot.size).toBe(0);
  });

  it.each(["manual", "prompt"] as const)("%s 模式可领取超过堆叠上限的旧行与货币", mode => {
    state.world.items.find(item => item.id === potionId)!.maxStack = 10;
    npc.inventory = [{ itemId: potionId, quantity: 10 }];
    npc.relationships[player.id] = { dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 }, favorability: 100, updatedAt: 0, sourceEventIds: [] };
    const pending = drop(mode);
    expect(pending.items[0].quantity).toBe(14);
    const restored = deserializeState(structuredClone(serializeState(state)), structuredClone(state.world), state.timelineId);
    const planned = buildResolveLootEvents(restored, player.id, { dropId: pending.id, kind: "claim", all: true });
    expect(planned.filter(event => event.type === "ITEM_ACQUIRED").map(event => event.payload.quantity)).toEqual([10, 4]);
    apply(planned);
    expect(player.inventory.filter(slot => slot.itemId === potionId).map(slot => slot.quantity)).toEqual([10, 4]);
    expect(player.currencies[goldId]).toBe(27);
    expect(state.pendingLoot.size).toBe(0);
  });

  it("拆分奖励时先填满已有堆，单格上限为 1 的物品各占一格", () => {
    state.world.items.find(item => item.id === potionId)!.maxStack = 10;
    state.world.items.find(item => item.id === secondItemId)!.maxStack = 1;
    state.world.items.find(item => item.id === secondItemId)!.unique = false;
    player.inventory.push({ itemId: potionId, quantity: 8 });
    npc.inventory = [{ itemId: potionId, quantity: 14 }, { itemId: secondItemId, quantity: 3 }];
    const pending = drop("manual");
    const planned = buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", all: true });
    expect(planned.filter(event => event.type === "ITEM_ACQUIRED" && event.payload.itemId === potionId).map(event => event.payload.quantity)).toEqual([2, 10, 2]);
    expect(planned.filter(event => event.type === "ITEM_ACQUIRED" && event.payload.itemId === secondItemId).map(event => event.payload.quantity)).toEqual([1, 1, 1]);
    apply(planned);
    expect(player.inventory.filter(slot => slot.itemId === potionId).map(slot => slot.quantity)).toEqual([10, 10, 2]);
    expect(player.inventory.filter(slot => slot.itemId === secondItemId).map(slot => slot.quantity)).toEqual([1, 1, 1]);
    expect(state.pendingLoot.size).toBe(0);
  });

  it("旧清单中多个同物品行在同一批领取时共享新堆的剩余容量", () => {
    state.world.items.find(item => item.id === potionId)!.maxStack = 10;
    player.inventory.push({ itemId: potionId, quantity: 8 });
    const pending = drop("manual");
    pending.items = [{ id: "old-row-a", itemId: potionId, quantity: 3 }, { id: "old-row-b", itemId: potionId, quantity: 12 }];
    const planned = buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", itemIds: ["old-row-a", "old-row-b"] });
    expect(planned.filter(event => event.type === "ITEM_ACQUIRED").map(event => event.payload.quantity)).toEqual([2, 1, 9, 3]);
    apply(planned);
    expect(player.inventory.filter(slot => slot.itemId === potionId).map(slot => slot.quantity)).toEqual([10, 10, 3]);
    expect(state.pendingLoot.get(pending.id)?.items).toEqual([]);
  });

  it("manual 可领取选中的整行与币种，其他内容留存直到全领", () => {
    const pending = drop();
    const item = pending.items.find((row) => row.itemId === potionId)!;
    apply(buildResolveLootEvents(state, player.id, {
      dropId: pending.id, kind: "claim", itemIds: [item.id], currencyIds: [goldId],
    }));
    const remaining = state.pendingLoot.get(pending.id)!;
    expect(remaining.items).toHaveLength(1);
    expect(remaining.currencies).toEqual({ "other-currency": 7 });
    expect(player.currencies[goldId]).toBe(20);
    expect(player.currencies["other-currency"] ?? 0).toBe(0);
    apply(buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", all: true }));
    expect(state.pendingLoot.size).toBe(0);
    expect(player.currencies["other-currency"]).toBe(7);
    expect(() => buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", all: true })).toThrow(/不存在/);
  });

  it("非法、重复、空选择整批拒绝，不改变待领包和玩家财产", () => {
    const pending = drop();
    const before = structuredClone(pending);
    for (const input of [
      { itemIds: [pending.items[0].id, "missing"] },
      { itemIds: [pending.items[0].id, pending.items[0].id] },
      { currencyIds: [goldId, "missing"] },
      { currencyIds: [goldId, goldId] },
      {},
    ]) {
      expect(() => buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", ...input })).toThrow();
      expect(state.pendingLoot.get(pending.id)).toEqual(before);
      expect(player.inventory).toHaveLength(0);
      expect(player.currencies[goldId] ?? 0).toBe(0);
    }
  });

  it("离开地点不丢失奖励，但异地、其他角色、倒下和战斗中不可领取", () => {
    const pending = drop();
    const input = { dropId: pending.id, kind: "claim" as const, all: true };
    player.locationId = state.world.locations.find((location) => location.id !== pending.locationId)!.id;
    expect(() => buildResolveLootEvents(state, player.id, input)).toThrow(/返回/);
    player.locationId = pending.locationId;
    const other = createPlayerCharacter(state.world, { name: "其他玩家", startLocationId: pending.locationId });
    state.characters.set(other.id, other);
    expect(() => buildResolveLootEvents(state, other.id, input)).toThrow(/其他角色/);
    expect(() => buildResolveLootEvents(state, player.id, input, true)).toThrow(/战斗/);
    player.hp = 0;
    expect(() => buildResolveLootEvents(state, player.id, input)).toThrow(/可行动/);
    expect(state.pendingLoot.has(pending.id)).toBe(true);
  });

  it("放弃只删除剩余包，已经领取的财产保留", () => {
    const pending = drop();
    apply(buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", currencyIds: [goldId] }));
    apply(buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "discard" }));
    expect(state.pendingLoot.size).toBe(0);
    expect(player.currencies[goldId]).toBe(20);
    expect(player.inventory).toHaveLength(0);
  });

  it("多槽位物品合并一行，多敌人包互不覆盖，空背包不产生空包", () => {
    state.world.ruleset.combat.lootRules = "manual";
    npc.inventory.push({ itemId: potionId, quantity: 3 });
    const events = buildLootEvents(state, npc.id, player.id, "battle-1");
    apply(events);
    const first = [...state.pendingLoot.values()][0];
    expect(first.items.find((item) => item.itemId === potionId)?.quantity).toBe(5);
    const enemy = createNpcCharacter(state.world, state.timelineId, { name: "第二人", locationId: player.locationId });
    state.characters.set(enemy.id, enemy);
    expect(buildLootEvents(state, enemy.id, player.id, "battle-1")).toEqual([]);
    enemy.currencies[goldId] = 4;
    apply(buildLootEvents(state, enemy.id, player.id, "battle-1"));
    expect(state.pendingLoot.size).toBe(2);
    expect(state.pendingLoot.get(first.id)).toEqual(first);
  });

  it("待领包随快照恢复，克隆后的领取或放弃不修改原状态", () => {
    const pending = drop();
    const serialized = serializeState(state);
    const restored = deserializeState(structuredClone(serialized), structuredClone(state.world), "restored");
    expect(restored.pendingLoot.get(pending.id)).toEqual(pending);
    const cloned = cloneGameState(state);
    cloned.pendingLoot.get(pending.id)!.items[0].quantity = 99;
    cloned.pendingLoot.get(pending.id)!.currencies[goldId] = 123;
    expect(state.pendingLoot.get(pending.id)!.items[0].quantity).not.toBe(99);
    expect(state.pendingLoot.get(pending.id)!.currencies[goldId]).toBe(20);
    expect(restored.pendingLoot.get(pending.id)).toEqual(pending);
  });

  it("新事件均为 restricted，合法载荷通过schema，坏掉落包被拒绝", () => {
    const pending = drop();
    const events = [
      { type: "LOOT_DROPPED", payload: { drop: pending } },
      ...buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "claim", all: true }).filter((event) => event.type === "LOOT_CLAIMED"),
      ...buildResolveLootEvents(state, player.id, { dropId: pending.id, kind: "discard" }),
    ];
    for (const event of events) {
      const def = LOOT_EVENT_TYPES.find((definition) => definition.type === event.type)!;
      expect(def.defaultTier).toBe("restricted");
      expect(validateAgainstSchema(event.payload, def.payloadSchema).ok).toBe(true);
    }
    expect(isLootDrop(pending)).toBe(true);
    expect(isLootDrop({ ...pending, currencies: { [goldId]: Number.NaN } })).toBe(false);
    expect(isLootDrop({ ...pending, items: [...pending.items, pending.items[0]] })).toBe(false);
    expect(isLootDrop({ ...pending, currencies: {}, items: [] })).toBe(false);
  });
});
