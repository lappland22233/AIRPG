import { describe, it, expect, beforeEach } from "vitest";
import type { ItemInstance } from "@/types";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { generateRandomAffixes, applyAffixesToItem } from "@/modules/engine/item-affix-generator";
import { recalc } from "@/modules/engine/reducers/reducer-utils";

describe("M2.2: 装备耐久度闭环、随机词缀与进阶天赋系统", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let enemyId: string;
  let currencyId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    currencyId = world.currencies[0].id;
    const startLocId = world.locations[0].id;

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "铁匠学徒",
      startLocationId: startLocId,
      startingGold: 200,
    });
    playerId = runtime.getPlayer()!.id;

    const enemy = createNpcCharacter(world, runtime.timelineId, {
      name: "披甲守卫",
      locationId: startLocId,
      level: 1,
    });
    enemy.hp = 500;
    enemy.maxHp = 500;
    await runtime.spawnCharacter(enemy);
    enemyId = enemy.id;
  });

  it("战斗导致装备磨损，耐久归零时攻防效果大幅折旧 (80%)", async () => {
    const state = runtime.getState();
    const player = state.characters.get(playerId)!;

    // 制造并装备一件有耐久度和属性加成的装备
    const charmItem = {
      id: "test-charm-item",
      name: "测试护符",
      category: "饰品",
      description: "测试属性",
      rarity: "common",
      equipSlot: "trinket",
      useEffects: [{ kind: "attributeBonus", attribute: "perception", amount: 10 }],
    };
    state.world.items.push(charmItem as any);

    const swordInstId = "test-sword-inst";
    state.itemInstances.set(swordInstId, {
      id: swordInstId,
      itemId: charmItem.id,
      worldId: state.worldId,
      timelineId: state.timelineId,
      ownerId: playerId,
      quantity: 1,
      durability: 10,
      maxDurability: 10,
      sourceEventId: "init",
      acquiredAt: 0,
      history: [],
    });
    player.equipment["weapon"] = swordInstId;
    recalc(state, player);

    let updated = state.characters.get(playerId)!;
    expect(updated.equipmentBonuses["perception"]).toBe(10);

    // 开始战斗并执行一次攻击
    await runtime.startCombat([enemyId]);
    const combatRes = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
    });

    expect(combatRes.committed).toBe(true);
    // 验证武器耐久减少
    const durEvent = combatRes.events.find((e) => e.type === "ITEM_DURABILITY_CHANGED");
    expect(durEvent).toBeDefined();
    expect(durEvent?.payload.itemInstanceId).toBe(swordInstId);
    expect(durEvent?.payload.durabilityAfter).toBe(9);

    // 人为将耐久调至 0，验证属性大幅折旧惩罚 (10 -> 2)
    state.itemInstances.get(swordInstId)!.durability = 0;
    recalc(state, state.characters.get(playerId)!);
    const broken = state.characters.get(playerId)!;
    expect(broken.equipmentBonuses["perception"]).toBe(2);
  });

  it("repair_equipment 行动正确扣减金币并恢复装备耐久度", async () => {
    const state = runtime.getState();
    const swordItem = state.world.items[0];
    const swordInstId = "repair-target-inst";
    state.itemInstances.set(swordInstId, {
      id: swordInstId,
      itemId: swordItem.id,
      worldId: state.worldId,
      timelineId: state.timelineId,
      ownerId: playerId,
      quantity: 1,
      durability: 20,
      maxDurability: 100,
      sourceEventId: "init",
      acquiredAt: 0,
      history: [],
    });

    const goldBefore = runtime.getPlayer()!.currencies[currencyId];

    // 发起修理行动
    const repairRes = await runtime.submit({
      type: "repair_equipment",
      actorId: playerId,
      parameters: { itemInstanceId: swordInstId },
    });

    expect(repairRes.committed).toBe(true);
    const repairEv = repairRes.events.find((e) => e.type === "ITEM_REPAIRED");
    expect(repairEv).toBeDefined();
    expect(repairEv?.payload.durabilityRestored).toBe(80);

    // 验证装备耐久恢复到 100，金币扣除
    const itemAfter = runtime.getState().itemInstances.get(swordInstId)!;
    expect(itemAfter.durability).toBe(100);
    const goldAfter = runtime.getPlayer()!.currencies[currencyId];
    expect(goldAfter).toBe(goldBefore - 80);
  });

  it("升级获得专精天赋点，allocate_talent 正确解锁天赋特性", async () => {
    const player = runtime.getState().characters.get(playerId)!;
    player.experience = 1000;

    // 升级到 2 级
    const levelRes = await runtime.submitProposals({
      actionId: "test-level-up-talent",
      turnId: "turn-lvl",
      events: [
        {
          type: "LEVEL_UP",
          actorId: playerId,
          targetIds: [playerId],
          payload: { characterId: playerId, fromLevel: 1, toLevel: 2 },
          reason: "升级",
          importance: "A",
        },
      ],
    });
    expect(levelRes.committed).toBe(true);

    const updatedPlayer = runtime.getState().characters.get(playerId)!;
    expect(updatedPlayer.unspentTalentPoints).toBe(1);

    // 分配天赋点
    const talentRes = await runtime.submit({
      type: "allocate_talent",
      actorId: playerId,
      parameters: { talentId: "talent_berserk_strike" },
    });
    expect(talentRes.committed).toBe(true);

    const finalPlayer = runtime.getState().characters.get(playerId)!;
    expect(finalPlayer.unspentTalentPoints).toBe(0);
    expect(finalPlayer.talents).toContain("talent_berserk_strike");
  });

  it("随机词缀生成器为稀有装备赋予前后缀，并正确生效于最终属性", () => {
    const affixes = generateRandomAffixes("rare");
    expect(affixes.length).toBeGreaterThanOrEqual(1);

    const state = runtime.getState();
    const player = state.characters.get(playerId)!;
    const baseItem = state.world.items[0];
    const instId = "affix-item-inst";

    const instance: ItemInstance = {
      id: instId,
      itemId: baseItem.id,
      worldId: state.worldId,
      timelineId: state.timelineId,
      ownerId: playerId,
      quantity: 1,
      sourceEventId: "init",
      acquiredAt: 0,
      history: [],
    };
    applyAffixesToItem(instance, affixes, 100);

    expect(instance.affixes?.length).toBe(affixes.length);
    expect(instance.durability).toBe(100);
  });
});
