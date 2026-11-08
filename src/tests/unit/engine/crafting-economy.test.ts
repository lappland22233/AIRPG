import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { RecipeDefinition, ItemDefinition } from "@/types";

describe("M1.3: 打造配方体系与经济漏斗（客栈休整）", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let currencyId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    currencyId = world.currencies[0].id;

    // 增加锻造材料与成品物品定义
    const ironOre: ItemDefinition = {
      id: "mat_iron_ore",
      name: "铁矿石",
      category: "material",
      description: "未经冶炼的粗铁矿",
      rarity: "common",
      weight: 1,
      maxStack: 99,
      currencyId,
      unique: false,
      tradeable: true,
      droppable: true,
      consumable: false,
    };
    const craftedSword: ItemDefinition = {
      id: "weapon_iron_sword",
      name: "精铸铁剑",
      category: "weapon",
      description: "工匠亲手打造的坚固铁剑",
      rarity: "uncommon",
      weight: 3,
      maxStack: 1,
      currencyId,
      equipSlot: "mainHand",
      unique: false,
      tradeable: true,
      droppable: true,
      consumable: false,
    };
    world.items.push(ironOre, craftedSword);

    // 增加铁剑打造配方
    const swordRecipe: RecipeDefinition = {
      id: "recipe_iron_sword",
      name: "精铸铁剑打造",
      category: "blacksmith",
      description: "消耗铁矿石与金币锻造铁剑",
      inputMaterials: [{ itemId: "mat_iron_ore", count: 3 }],
      outputItems: [{ itemId: "weapon_iron_sword", count: 1 }],
      costGold: 25,
    };
    world.recipes = [swordRecipe];

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "工匠学徒",
      startLocationId: world.locations[0].id,
      startingGold: 100,
    });
    playerId = runtime.getPlayer()!.id;
  });

  it("原料不足或金币不足时打造被拒绝", async () => {
    // 尚未获得铁矿石，尝试打造抛出原料不足异常
    await expect(
      runtime.submit({
        type: "craft_item",
        actorId: playerId,
        parameters: { recipeId: "recipe_iron_sword" },
      }),
    ).rejects.toThrow("原料不足");
  });

  it("材料与金币充足时成功制造，正确扣除材料、扣减金币并获得产物", async () => {
    // 先给予玩家 5 块铁矿石
    await runtime.submit({
      type: "grant_item",
      actorId: playerId,
      parameters: { itemId: "mat_iron_ore", quantity: 5, reason: "矿山采集" },
    });

    const goldBefore = runtime.getState().characters.get(playerId)!.currencies[currencyId] ?? 0;

    // 执行打造
    const craftRes = await runtime.submit({
      type: "craft_item",
      actorId: playerId,
      parameters: { recipeId: "recipe_iron_sword" },
    });

    expect(craftRes.committed).toBe(true);
    const craftEvent = craftRes.events.find((e) => e.type === "ITEM_CRAFTED");
    expect(craftEvent).toBeDefined();
    expect(craftEvent?.payload.recipeId).toBe("recipe_iron_sword");

    // 验证金币扣除了 25
    const goldAfter = runtime.getState().characters.get(playerId)!.currencies[currencyId];
    expect(goldAfter).toBe(goldBefore - 25);

    // 验证背包中铁矿石剩余 2 块，且获得了 1 把精铸铁剑
    const inv = runtime.getState().characters.get(playerId)!.inventory;
    const remainingOre = inv.find((s) => s.itemId === "mat_iron_ore")?.quantity ?? 0;
    const crafted = inv.find((s) => s.itemId === "weapon_iron_sword")?.quantity ?? 0;
    expect(remainingOre).toBe(2);
    expect(crafted).toBe(1);
  });

  it("客栈休整：扣除住宿费用，触发 SERVICE_FEE_PAID，并获得完全恢复", async () => {
    const player = runtime.getState().characters.get(playerId)!;
    player.hp = 10;
    const goldBefore = player.currencies[currencyId] ?? 0;

    // 选择客栈住宿 8 小时
    const restRes = await runtime.submit({
      type: "rest",
      actorId: playerId,
      parameters: { hours: 8, stayAtInn: true },
    });

    expect(restRes.committed).toBe(true);
    const feeEvent = restRes.events.find((e) => e.type === "SERVICE_FEE_PAID");
    expect(feeEvent).toBeDefined();
    expect(feeEvent?.payload.serviceType).toBe("inn_stay");

    // 验证金币扣除 40
    const goldAfter = runtime.getState().characters.get(playerId)!.currencies[currencyId];
    expect(goldAfter).toBe(goldBefore - 40);

    // 验证生命完全恢复至满值
    expect(runtime.getState().characters.get(playerId)!.hp).toBe(player.maxHp);
  });

  it("金币不足时客栈住宿被拒绝", async () => {
    // 清空玩家金币
    runtime.getState().characters.get(playerId)!.currencies[currencyId] = 0;

    await expect(
      runtime.submit({
        type: "rest",
        actorId: playerId,
        parameters: { hours: 8, stayAtInn: true },
      }),
    ).rejects.toThrow("金币不足，无法支付客栈住宿费用");
  });
});
