import { describe, expect, it } from "vitest";
import {
  checkFormulaSyntax,
  checkWorldLaunchable,
  validateWorld,
} from "@/modules/world/world-validator";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { createEmptyWorld } from "@/modules/world/world-schema";
import type { WorldDefinition } from "@/types";

describe("checkFormulaSyntax", () => {
  it("接受合法公式", () => {
    expect(checkFormulaSyntax("50 + 5 * constitution")).toBeNull();
    expect(checkFormulaSyntax("clamp(80 + 0.5 * (attackerAgility - defenderAgility), 20, 98)")).toBeNull();
    expect(checkFormulaSyntax("max(1, floor(attack * 1.5 - defense * 0.5))")).toBeNull();
    expect(checkFormulaSyntax("100 * level^2")).toBeNull();
  });

  it("拒绝危险字符与语法错误", () => {
    expect(checkFormulaSyntax("alert(1)")).not.toBeNull();
    expect(checkFormulaSyntax("1 + (2")).not.toBeNull();
    expect(checkFormulaSyntax("")).not.toBeNull();
    expect(checkFormulaSyntax("a === b")).not.toBeNull();
  });
});

describe("validateWorld", () => {
  it("提示没有可执行效果或含不支持效果的主动初始技能，同时兼容旧世界", () => {
    const world = buildGrayHarborWorld();
    const skill = world.skills.find((entry) => entry.type === "active")!;
    world.initialSkills = [{ skillId: skill.id, level: 1 }];
    skill.damageMultiplier = undefined;
    skill.effects = [];
    expect(validateWorld(world).warnings.some((entry) => entry.message.includes("没有可执行效果"))).toBe(true);
    expect(checkWorldLaunchable(world).ok).toBe(true);
    skill.effects = [{ kind: "custom", effectId: "unknown", params: {} }];
    expect(validateWorld(world).warnings.some((entry) => entry.message.includes("暂不支持"))).toBe(true);
  });
  it("空世界无错误但有警告，且启动检查不通过", () => {
    const world = createEmptyWorld();
    const result = validateWorld(world);
    // 空世界结构合法（校验通过），但缺少内容 → 警告
    expect(result.ok).toBe(true);
    expect(result.warnings.length).toBeGreaterThan(0);
    // 启动检查要求至少一个地点与一项属性
    const launch = checkWorldLaunchable(world);
    expect(launch.ok).toBe(false);
    expect(launch.errors.some((e) => e.path === "locations")).toBe(true);
  });

  it("内置模板通过校验且可启动", () => {
    const world = buildGrayHarborWorld();
    const result = validateWorld(world);
    expect(result.errors).toEqual([]);
    const launch = checkWorldLaunchable(world);
    expect(launch.ok).toBe(true);
  });

  it("检测重复属性 ID", () => {
    const world: WorldDefinition = buildGrayHarborWorld();
    world.attributeDefinitions.push({ ...world.attributeDefinitions[0] });
    const result = validateWorld(world);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.message.includes("属性 ID 重复"))).toBe(true);
  });

  it("允许世界专属的 0~1000 整数刻度并拒绝越界或非整数", () => {
    const world = buildGrayHarborWorld();
    world.attributeDefinitions[0].min = 0;
    world.attributeDefinitions[0].max = 1000;
    world.attributeDefinitions[0].defaultValue = 50;
    expect(validateWorld(world).errors.filter((issue) => issue.path === `attributes.${world.attributeDefinitions[0].id}`)).toEqual([]);

    world.attributeDefinitions[0].max = 1001;
    world.attributeDefinitions[0].defaultValue = 10.5;
    const invalid = validateWorld(world).errors.filter((issue) => issue.path === `attributes.${world.attributeDefinitions[0].id}`);
    expect(invalid.some((issue) => issue.message.includes("0~1000"))).toBe(true);
    expect(invalid.some((issue) => issue.message.includes("整数"))).toBe(true);
  });

  it("检测断裂的地点连接", () => {
    const world = buildGrayHarborWorld();
    world.connections.push({
      id: "bad-conn",
      fromId: "not-exist",
      toId: world.locations[0].id,
      travelMinutes: 5,
      bidirectional: true,
    });
    const result = validateWorld(world);
    expect(result.errors.some((e) => e.message.includes("起点不存在"))).toBe(true);
  });

  it("检测上下文预算比例之和不为 1", () => {
    const world = buildGrayHarborWorld();
    world.memoryConfig.contextBudget.fixedPrefixRatio = 0.5;
    const result = validateWorld(world);
    expect(result.errors.some((e) => e.path.includes("contextBudget"))).toBe(true);
  });

  it("检测检索权重之和不为 1", () => {
    const world = buildGrayHarborWorld();
    world.ruleset.memoryRetention.retentionWeights.relevance = 0.9;
    const result = validateWorld(world);
    expect(result.errors.some((e) => e.path.includes("retentionWeights"))).toBe(true);
  });

  it("检测结局条件引用不存在的结局", () => {
    const world = buildGrayHarborWorld();
    world.ruleset.endingConditions.push({ endingId: "no-such-ending", conditions: [] });
    const result = validateWorld(world);
    expect(result.errors.some((e) => e.message.includes("结局条件"))).toBe(true);
  });

  it("默认公式数值符合提示词约束", () => {
    const f = buildGrayHarborWorld().ruleset.formulas;
    expect(f.critChance).toBe(0.05);
    expect(f.critMultiplier).toBe(1.5);
    expect(f.levelCap).toBe(100);
    expect(f.expRequired).toBe("100 * level^2");
  });
});
