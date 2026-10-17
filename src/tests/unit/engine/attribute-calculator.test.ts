import { describe, expect, it } from "vitest";
import {
  clamp,
  computeDerivedStats,
  computeEquipmentBonuses,
  computeFinalAttributes,
} from "@/modules/engine/attribute-calculator";
import { createDefaultRuleset } from "@/modules/world/world-schema";
import { DEFAULT_ATTRIBUTES } from "@/modules/world/world-schema";
import { SeedableRandom } from "@/modules/engine/random-source";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";

describe("属性计算", () => {
  it("最终属性 = clamp(基础+装备+临时, min, max)", () => {
    const final = computeFinalAttributes(
      { strength: 10 },
      { strength: 5 },
      { strength: 2 },
      DEFAULT_ATTRIBUTES,
    );
    expect(final.strength).toBe(17);
  });

  it("上下限 clamp 生效", () => {
    const defs = [{ id: "x", name: "X", abbreviation: "X", min: 1, max: 100, defaultValue: 10, description: "", isPrimary: true }];
    expect(computeFinalAttributes({ x: 0 }, {}, {}, defs).x).toBe(1);
    expect(computeFinalAttributes({ x: 200 }, {}, {}, defs).x).toBe(100);
    expect(clamp(150, 0, 98)).toBe(98);
  });

  it("衍生属性按默认公式（无重复叠加）", () => {
    const rules = createDefaultRuleset();
    const derived = computeDerivedStats({ constitution: 12, intelligence: 8, strength: 10 }, rules, { attack: 0, defense: 0 });
    expect(derived.maxHp).toBe(50 + 5 * 12);
    expect(derived.maxMp).toBe(20 + 3 * 8);
    expect(derived.attack).toBe(20);
    expect(derived.defense).toBe(12);
  });

  it("装备加成只计入一次（equipmentBonuses 与 finalAttributes 分离）", () => {
    const world = testWorld();
    const itemDefs = new Map(world.items.map((i) => [i.id, i]));
    // 铜护符：perception +1
    const instanceId = "inst-1";
    const instances = new Map([
      [instanceId, { id: instanceId, itemId: world.items[4].id, worldId: world.id, timelineId: "main", ownerId: "p", quantity: 1, sourceEventId: "e", acquiredAt: 0, history: [] }],
    ]);
    const bonuses = computeEquipmentBonuses({ trinket: instanceId }, instances, itemDefs, ["perception"]);
    expect(bonuses.perception).toBe(1);
    const final = computeFinalAttributes({ perception: 10 }, bonuses, {}, world.attributeDefinitions);
    expect(final.perception).toBe(11);
  });
});

describe("随机源", () => {
  it("同种子产生同序列（可复现）", () => {
    const a = new SeedableRandom(42);
    const b = new SeedableRandom(42);
    const seqA = [a.next(), a.next(), a.next()];
    const seqB = [b.next(), b.next(), b.next()];
    expect(seqA).toEqual(seqB);
  });

  it("不同种子产生不同序列", () => {
    const a = new SeedableRandom(1);
    const b = new SeedableRandom(2);
    expect(a.next()).not.toBe(b.next());
  });

  it("int/chance 在范围内", () => {
    const r = new SeedableRandom(7);
    for (let i = 0; i < 100; i++) {
      const v = r.int(3, 6);
      expect(v).toBeGreaterThanOrEqual(3);
      expect(v).toBeLessThanOrEqual(6);
    }
    const c = new SeedableRandom(7);
    for (let i = 0; i < 50; i++) {
      expect(typeof c.chance(0.5)).toBe("boolean");
    }
  });
});

describe("角色工厂", () => {
  it("玩家角色初始属性符合公式且不超上限", () => {
    const world = testWorld();
    const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
    expect(player.hp).toBe(player.maxHp);
    expect(player.maxHp).toBe(50 + 5 * 10);
    expect(player.maxMp).toBe(20 + 3 * 10);
    expect(player.alive).toBe(true);
    expect(player.level).toBe(1);
  });

  it("种族修正作用于基础属性", () => {
    const world = testWorld();
    const siren = world.races.find((r) => r.name === "海妖裔")!;
    const player = createPlayerCharacter(world, { name: "海裔", raceId: siren.id });
    expect(player.baseAttributes.perception).toBe(12);
    expect(player.finalAttributes.perception).toBe(12);
  });

  it("NPC 创建", () => {
    const world = testWorld();
    const npc = createNpcCharacter(world, "main", { name: "码头守卫", locationId: world.locations[1].id });
    expect(npc.kind).toBe("npc");
    expect(npc.alive).toBe(true);
    expect(npc.locationId).toBe(world.locations[1].id);
  });
});
