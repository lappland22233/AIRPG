/**
 * 交易定价单元测试（economy/pricing）：
 * 基准价取 ItemDefinition.buyPrice / sellPrice，再按「NPC 对玩家的好感度」档位倍率定价。
 * 覆盖：五档折扣的买入/卖出价、不接管（-1）语义（没配价格 / 无交易对象）、
 * 数量换算（Math.round 四舍五入）与折扣文案 discountLabelOf。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { priceFor, discountLabelOf } from "@/modules/economy/pricing";
import type { GameState } from "@/modules/engine/game-state";
import type { WorldDefinition } from "@/types";

describe("交易定价 pricing", () => {
  let world: WorldDefinition;
  let state: GameState;
  let playerId: string;
  let npcId: string; // 老盐（定价读取「NPC → 玩家」的好感度）

  beforeEach(resetDatabase);
  beforeEach(async () => {
    world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    state = runtime.getState();
    playerId = runtime.getPlayer()!.id;
    npcId = [...state.characters.values()].find((c) => c.name === "老盐")!.id;
  });

  /** 直接设置「老盐 → 玩家」的好感度（favorability 由 AI favorDelta 驱动，测试直接落状态） */
  function setFavorability(value: number): void {
    const npc = state.characters.get(npcId)!;
    npc.relationships[playerId] = {
      dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
      favorability: value,
      updatedAt: 0,
      sourceEventIds: [],
    };
  }

  function itemOf(name: string) {
    return world.items.find((i) => i.name === name)!;
  }

  describe("五档折扣：买入价（玩家付钱，cost = round(buyPrice × 数量 × (2 - mult))）", () => {
    // 生锈的短剑 buyPrice = 15；期望值 = Math.round(15 × (2 - mult))
    it.each([
      [75, 1.35, 10], // 交心：实付 65% → round(9.75)
      [40, 1.15, 13], // 熟络：实付 85% → round(12.75)
      [0, 1.0, 15], // 平常：原价
      [-40, 0.85, 17], // 疏远：实付 115% → round(17.25)
      [-80, 0.7, 20], // 冷淡：实付 130% → round(19.5) 四舍五入进一
    ])("好感度 %i（倍率 %s）→ 短剑买入价 %i", (favor, _mult, expected) => {
      setFavorability(favor);
      expect(priceFor(state, playerId, npcId, itemOf("生锈的短剑").id, 1, "buy")).toBe(expected);
    });
  });

  describe("五档折扣：卖出价（玩家收钱，gain = round(sellPrice × 数量 × mult)）", () => {
    // 生锈的短剑 sellPrice = 5；期望值 = Math.round(5 × mult)
    it.each([
      [75, 1.35, 7], // 交心：round(6.75)
      [40, 1.15, 6], // 熟络：round(5.75)
      [0, 1.0, 5], // 平常：原价
      [-40, 0.85, 4], // 疏远：round(4.25)
      [-80, 0.7, 4], // 冷淡：round(3.5) 四舍五入进一
    ])("好感度 %i（倍率 %s）→ 短剑卖出价 %i", (favor, _mult, expected) => {
      setFavorability(favor);
      expect(priceFor(state, playerId, npcId, itemOf("生锈的短剑").id, 1, "sell")).toBe(expected);
    });
  });

  describe("数量换算", () => {
    it("买入：治疗药水 buyPrice 25 × 3，平常价 75 / 熟络价 64", () => {
      setFavorability(0);
      expect(priceFor(state, playerId, npcId, itemOf("治疗药水").id, 3, "buy")).toBe(75);
      setFavorability(40); // mult 1.15 → round(75 × 0.85) = round(63.75)
      expect(priceFor(state, playerId, npcId, itemOf("治疗药水").id, 3, "buy")).toBe(64);
    });

    it("卖出：治疗药水 sellPrice 8 × 3，平常价 24 / 交心价 32", () => {
      setFavorability(0);
      expect(priceFor(state, playerId, npcId, itemOf("治疗药水").id, 3, "sell")).toBe(24);
      setFavorability(75); // mult 1.35 → round(24 × 1.35) = round(32.4)
      expect(priceFor(state, playerId, npcId, itemOf("治疗药水").id, 3, "sell")).toBe(32);
    });
  });

  describe("不接管（返回 -1，调用方沿用自报金额）", () => {
    it("物品没配 buyPrice → 买入不接管", () => {
      setFavorability(75);
      // 旧海图没有 buyPrice / sellPrice
      expect(priceFor(state, playerId, npcId, itemOf("旧海图").id, 1, "buy")).toBe(-1);
    });

    it("物品没配 sellPrice → 卖出不接管", () => {
      setFavorability(75);
      expect(priceFor(state, playerId, npcId, itemOf("旧海图").id, 1, "sell")).toBe(-1);
    });

    it("无交易对象（counterparty 缺失）→ 不接管", () => {
      setFavorability(75);
      expect(priceFor(state, playerId, undefined, itemOf("生锈的短剑").id, 1, "buy")).toBe(-1);
      expect(priceFor(state, playerId, undefined, itemOf("生锈的短剑").id, 1, "sell")).toBe(-1);
    });

    it("交易对象查不到角色 → 视为无交易对象，不接管", () => {
      expect(priceFor(state, playerId, "不存在的角色", itemOf("生锈的短剑").id, 1, "buy")).toBe(-1);
    });
  });

  describe("折扣文案 discountLabelOf", () => {
    it.each([
      [1.35, "交心价 · 65 折"],
      [1.15, "熟络价 · 85 折"],
      [1.0, "平常价 · 原价"],
      [0.85, "疏远价 · 115 折"],
      [0.7, "冷淡价 · 130 折"],
    ])("倍率 %s → 「%s」", (mult, label) => {
      expect(discountLabelOf(mult)).toBe(label);
    });

    it("非档位倍率兜底为「一般价」", () => {
      expect(discountLabelOf(1.2)).toBe("一般价 · 80 折");
    });
  });
});
