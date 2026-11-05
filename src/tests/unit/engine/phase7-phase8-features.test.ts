import { describe, expect, it } from "vitest";
import { ENGINE_CONSTANTS } from "@/config/engine-constants";
import {
  computePassiveBonuses,
  computeFinalAttributes,
  recalculateCharacter,
} from "@/modules/engine/attribute-calculator";
import { startCombat } from "@/modules/engine/combat-engine";
import { createEmptyState, applyEvents } from "@/modules/engine/game-state";
import { createPlayerCharacter, createNpcCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { SkillDefinition } from "@/types";

describe("阶段七与阶段八功能特性：常数、被动特技、战斗挂接与解耦契约", () => {
  it("ENGINE_CONSTANTS 常量库具备预期的完整结构与数值边界", () => {
    expect(ENGINE_CONSTANTS.DEFAULT_STARTING_GOLD).toBe(100);
    expect(ENGINE_CONSTANTS.MAX_PARTY_SIZE).toBe(8);
    expect(ENGINE_CONSTANTS.MAX_DERIVE_ITERATIONS).toBe(5);
    expect(ENGINE_CONSTANTS.MAX_AI_PROPOSALS_PER_TURN).toBe(8);
    expect(ENGINE_CONSTANTS.FAVORABILITY.MIN).toBe(-100);
    expect(ENGINE_CONSTANTS.FAVORABILITY.MAX).toBe(100);
    expect(ENGINE_CONSTANTS.STREAM_PAGE_SIZE).toBe(40);
  });

  it("computePassiveBonuses 正确汇总已习得的被动技能属性加成", () => {
    const passiveStrength: SkillDefinition = {
      id: "strength-boost",
      name: "蛮力潜能",
      description: "每级增加 3 点力量",
      type: "passive",
      maxLevel: 5,
      effects: [
        { kind: "attributeBonus", attribute: "strength", amount: 3, temporary: false },
      ],
    };

    const activeHeal: SkillDefinition = {
      id: "heal",
      name: "圣光治疗",
      description: "主动治疗",
      type: "active",
      maxLevel: 3,
      effects: [{ kind: "heal", amount: 10 }],
    };

    const skills = [
      { skillId: "strength-boost", level: 2 },
      { skillId: "heal", level: 1 },
    ];

    const bonuses = computePassiveBonuses(
      skills,
      [passiveStrength, activeHeal],
      ["strength", "agility", "constitution"],
    );

    // 2 级 * 3 点 = 6 点力量
    expect(bonuses.strength).toBe(6);
    expect(bonuses.agility).toBe(0);
    expect(bonuses.constitution).toBe(0);
  });

  it("computeFinalAttributes 将基础、装备、临时与被动加成联合计算并受界限 clamp", () => {
    const definitions = [
      { id: "strength", name: "力量", abbreviation: "STR", description: "", defaultValue: 10, min: 1, max: 100, isPrimary: true },
      { id: "agility", name: "敏捷", abbreviation: "AGI", description: "", defaultValue: 10, min: 1, max: 100, isPrimary: true },
    ];

    const base = { strength: 10, agility: 10 };
    const equip = { strength: 5, agility: 0 };
    const temp = { strength: 2, agility: 0 };
    const passive = { strength: 8, agility: 4 };

    const final = computeFinalAttributes(base, equip, temp, definitions, passive);

    // strength: 10 + 5 + 2 + 8 = 25
    expect(final.strength).toBe(25);
    // agility: 10 + 0 + 0 + 4 = 14
    expect(final.agility).toBe(14);
  });

  it("recalculateCharacter 在传入 skillDefs 时将角色被动技能加成全量应用至最终属性", () => {
    const world = testWorld();
    const passiveSkill: SkillDefinition = {
      id: "passive-fortitude",
      name: "坚韧体质",
      description: "+4 体质",
      type: "passive",
      maxLevel: 3,
      effects: [{ kind: "attributeBonus", attribute: "constitution", amount: 4, temporary: false }],
    };
    world.skills.push(passiveSkill);

    const char = createPlayerCharacter(world, { name: "测试勇士" });
    const baseCon = char.finalAttributes.constitution;

    char.skills.push({ skillId: "passive-fortitude", level: 1 });

    const updated = recalculateCharacter(
      char,
      world.attributeDefinitions,
      world.ruleset,
      new Map(),
      new Map(),
      world.skills,
    );

    expect(updated.finalAttributes.constitution).toBe(baseCon + 4);
  });

  it("startCombat 在参战者具有被动状态技能时派生 STATUS_EFFECT_ADDED 事件", () => {
    const world = testWorld();
    const shieldBuff: SkillDefinition = {
      id: "passive-aegis",
      name: "神圣战盾",
      description: "开战获得护盾",
      type: "passive",
      maxLevel: 1,
      effects: [{ kind: "addStatus", effectId: "aegis_shield", durationTurns: 3 }],
    };
    world.skills.push(shieldBuff);

    const state = createEmptyState(world, "main");
    const player = createPlayerCharacter(world, { name: "圣骑士" });
    player.skills.push({ skillId: "passive-aegis", level: 1 });
    const enemy = createNpcCharacter(world, "main", { id: "goblin", name: "哥布林", locationId: player.locationId });

    state.characters.set(player.id, player);
    state.characters.set(enemy.id, enemy);

    const { events } = startCombat(state, [player.id], [enemy.id], 42);

    expect(events.some((e) => e.type === "COMBAT_STARTED")).toBe(true);
    const buffEvent = events.find((e) => e.type === "STATUS_EFFECT_ADDED");
    expect(buffEvent).toBeDefined();
    expect(buffEvent?.payload.characterId).toBe(player.id);
    expect(buffEvent?.payload.effectId).toBe("aegis_shield");
    expect(buffEvent?.payload.remainingTurns).toBe(3);
  });
});
