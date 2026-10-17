import { describe, expect, it } from "vitest";
import { formulaEvaluator } from "@/modules/engine/formula/formula-evaluator";
import { parseFormula, FormulaParseError, collectVariables } from "@/modules/engine/formula/formula-parser";
import { createDefaultRuleset } from "@/modules/world/world-schema";

describe("公式解析器", () => {
  it("解析并求值默认公式", () => {
    const rules = createDefaultRuleset();
    expect(formulaEvaluator.evaluate(rules.formulas.maxHp, { constitution: 10 })).toBe(100);
    expect(formulaEvaluator.evaluate(rules.formulas.maxHp, { constitution: 20 })).toBe(150);
    expect(formulaEvaluator.evaluate(rules.formulas.maxMp, { intelligence: 10 })).toBe(50);
    expect(formulaEvaluator.evaluate(rules.formulas.maxStamina, { constitution: 10 })).toBe(70);
    expect(formulaEvaluator.evaluate(rules.formulas.attack, { strength: 10, equipmentAttack: 5 })).toBe(25);
    expect(formulaEvaluator.evaluate(rules.formulas.defense, { constitution: 10, equipmentDefense: 3 })).toBe(13);
    expect(formulaEvaluator.evaluate(rules.formulas.expRequired, { level: 3 })).toBe(900);
  });

  it("命中率公式 clamp 到 20~98", () => {
    const rules = createDefaultRuleset();
    // 80 + 0.5×(攻敏-守敏)，极端差值触发 clamp
    const low = formulaEvaluator.evaluate(rules.formulas.hitChance, { attackerAgility: 1, defenderAgility: 200 });
    const high = formulaEvaluator.evaluate(rules.formulas.hitChance, { attackerAgility: 200, defenderAgility: 1 });
    expect(low).toBe(20);
    expect(high).toBe(98);
    const mid = formulaEvaluator.evaluate(rules.formulas.hitChance, { attackerAgility: 10, defenderAgility: 10 });
    expect(mid).toBe(80);
    const slight = formulaEvaluator.evaluate(rules.formulas.hitChance, { attackerAgility: 14, defenderAgility: 10 });
    expect(slight).toBe(82);
  });

  it("伤害公式：max(1, floor(attack×倍率-defense×0.5))", () => {
    const rules = createDefaultRuleset();
    expect(formulaEvaluator.evaluate(rules.formulas.damage, { attack: 20, defense: 10, skillMultiplier: 1 })).toBe(15);
    expect(formulaEvaluator.evaluate(rules.formulas.damage, { attack: 5, defense: 100, skillMultiplier: 1 })).toBe(1);
    expect(formulaEvaluator.evaluate(rules.formulas.damage, { attack: 20, defense: 10, skillMultiplier: 1.5 })).toBe(25);
  });

  it("运算符优先级与右结合幂", () => {
    expect(formulaEvaluator.evaluate("2 + 3 * 4", {})).toBe(14);
    expect(formulaEvaluator.evaluate("2 ^ 3 ^ 2", {})).toBe(512); // 右结合：2^(3^2)
    expect(formulaEvaluator.evaluate("-2 + 10", {})).toBe(8);
    expect(formulaEvaluator.evaluate("(2 + 3) * 4", {})).toBe(20);
    expect(formulaEvaluator.evaluate("10 / 4", {})).toBe(2.5);
    expect(formulaEvaluator.evaluate("10 / 0", {})).toBe(0); // 除零保护
  });

  it("拒绝危险语法（从解析层禁止任意代码）", () => {
    expect(() => parseFormula("alert(1)")).toThrow(FormulaParseError);
    expect(() => parseFormula("a = 1")).toThrow(FormulaParseError);
    expect(() => parseFormula("1 + (2")).toThrow(FormulaParseError);
    expect(() => parseFormula("foo(1, 2)")).toThrow(FormulaParseError);
    expect(() => parseFormula("")).toThrow(FormulaParseError);
    expect(() => parseFormula("1 + 2 )")).toThrow(FormulaParseError);
    expect(() => parseFormula("a.b")).toThrow(FormulaParseError);
    expect(() => parseFormula("'str'")).toThrow(FormulaParseError);
  });

  it("白名单函数可用", () => {
    expect(formulaEvaluator.evaluate("min(3, 5)", {})).toBe(3);
    expect(formulaEvaluator.evaluate("max(3, 5)", {})).toBe(5);
    expect(formulaEvaluator.evaluate("clamp(15, 0, 10)", {})).toBe(10);
    expect(formulaEvaluator.evaluate("floor(3.7)", {})).toBe(3);
    expect(formulaEvaluator.evaluate("ceil(3.2)", {})).toBe(4);
    expect(formulaEvaluator.evaluate("abs(-4)", {})).toBe(4);
    expect(formulaEvaluator.evaluate("round(3.5)", {})).toBe(4);
  });

  it("未定义变量取 0（宽容求值）", () => {
    expect(formulaEvaluator.evaluate("unknownAttr + 5", {})).toBe(5);
  });

  it("收集公式变量", () => {
    expect(collectVariables(parseFormula("2 * strength + equipmentAttack")).sort()).toEqual(["equipmentAttack", "strength"]);
  });
});
