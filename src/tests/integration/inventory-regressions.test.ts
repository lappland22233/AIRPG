import { beforeEach, describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { buildUseItemEvents, countInInventory } from "@/modules/engine/inventory-engine";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";

describe("库存结算回归", () => {
  beforeEach(resetDatabase);

  it("获得物品填满已有堆并分成不超过上限的新堆，刷新后保持一致", async () => {
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, { name: "玩家" });
    const playerId = runtime.getPlayer()!.id;
    const potion = world.items.find((item) => item.name === "治疗药水")!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 9 } });
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 3 } });
    const stacks = (game: GameRuntime) => game.getPlayer()!.inventory.filter((slot) => slot.itemId === potion.id).map((slot) => slot.quantity);
    expect(stacks(runtime)).toEqual([10, 2]);
    expect(stacks((await GameRuntime.load(world.id, runtime.timelineId))!)).toEqual([10, 2]);
  });

  it("初始装备可装备、刷新后保留实例并可卸下", async () => {
    const world = testWorld();
    await worldsRepository.put(world);
    const sword = world.items.find((item) => item.name === "生锈的短剑")!;
    const runtime = await GameRuntime.startNewGame(world, { name: "玩家", startingItems: [{ itemId: sword.id, quantity: 1 }] });
    const playerId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "equip", actorId: playerId, parameters: { itemId: sword.id } });
    expect(countInInventory(runtime.getPlayer()!, sword.id)).toBe(0);
    const instanceId = runtime.getPlayer()!.equipment[sword.equipSlot!]!;
    expect(runtime.getState().itemInstances.get(instanceId)?.itemId).toBe(sword.id);
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    await loaded.submit({ type: "unequip", actorId: playerId, parameters: { slot: sword.equipSlot } });
    expect(countInInventory(loaded.getPlayer()!, sword.id)).toBe(1);
    expect(loaded.getPlayer()!.inventory[0].instanceId).toBe(instanceId);
  });

  it("批量消耗药水按数量计算治疗并消耗相同数量", async () => {
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, { name: "玩家" });
    const playerId = runtime.getPlayer()!.id;
    const potion = world.items.find((item) => item.name === "治疗药水")!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 3 } });
    const events = buildUseItemEvents(runtime.getState(), playerId, potion.id, 3);
    expect(events.find((event) => event.type === "CHARACTER_HEALED")?.payload.amount).toBe(60);
    expect(events.find((event) => event.type === "ITEM_CONSUMED")?.payload.quantity).toBe(3);
    expect(() => buildUseItemEvents(runtime.getState(), playerId, potion.id, 0)).toThrow();
  });

  it("换装时卸下的旧装备保持自身原 itemId，不发生物品变异", async () => {
    const world = testWorld();
    // 增加一把高级剑
    const highSword = {
      ...world.items.find((item) => item.name === "生锈的短剑")!,
      id: "item_high_sword",
      name: "秘银圣剑",
    };
    world.items.push(highSword);
    await worldsRepository.put(world);

    const rustSword = world.items.find((item) => item.name === "生锈的短剑")!;
    const runtime = await GameRuntime.startNewGame(world, {
      name: "玩家",
      startingItems: [
        { itemId: rustSword.id, quantity: 1 },
        { itemId: highSword.id, quantity: 1 },
      ],
    });
    const playerId = runtime.getPlayer()!.id;

    // 先装备生锈的短剑
    await runtime.submit({ type: "equip", actorId: playerId, parameters: { itemId: rustSword.id } });
    const rustInstanceId = runtime.getPlayer()!.equipment[rustSword.equipSlot!]!;
    expect(rustInstanceId).toBeDefined();

    // 再装备秘银圣剑（替换掉生锈的短剑）
    await runtime.submit({ type: "equip", actorId: playerId, parameters: { itemId: highSword.id } });
    const highInstanceId = runtime.getPlayer()!.equipment[highSword.equipSlot!]!;
    expect(highInstanceId).toBeDefined();
    expect(highInstanceId).not.toBe(rustInstanceId);

    // 验证退回背包的旧装备实例其 itemId 仍然是生锈的短剑，没有变异成秘银圣剑
    const returnedSlot = runtime.getPlayer()!.inventory.find((slot) => slot.instanceId === rustInstanceId);
    expect(returnedSlot).toBeDefined();
    expect(returnedSlot?.itemId).toBe(rustSword.id);
    expect(runtime.getState().itemInstances.get(rustInstanceId)?.itemId).toBe(rustSword.id);
  });
});
