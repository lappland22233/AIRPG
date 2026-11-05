/**
 * 公式注册表：默认公式 ← 世界规则集覆盖 ← 插件覆写（预留 hook）。
 * 规则版本化：每次 setRuleset 递增版本并记录来源。
 */

import type { RuleFormulas, WorldRuleset } from "@/types/world";
import { formulaEvaluator, type FormulaScope } from "./formula-evaluator";
import { createDefaultRuleset } from "@/modules/world/world-schema";

export interface RulesetVersionInfo {
  version: number;
  changedBy: WorldRuleset["changedBy"];
  at: number;
  changeNote?: string;
}

/** 字符串型公式字段（表达式） */
type StringFormulaKey = {
  [K in keyof RuleFormulas]: RuleFormulas[K] extends string ? K : never;
}[keyof RuleFormulas];

/** 数值型公式字段 */
type NumericFormulaKey = {
  [K in keyof RuleFormulas]: RuleFormulas[K] extends number ? K : never;
}[keyof RuleFormulas];

export class FormulaRegistry {
  private formulas: RuleFormulas = createDefaultRuleset().formulas;
  private version = 1;
  private history: RulesetVersionInfo[] = [
    { version: 1, changedBy: "world_creator", at: Date.now(), changeNote: "默认公式" },
  ];

  /** 应用世界规则集（创建世界/切换世界时） */
  setRuleset(ruleset: Pick<WorldRuleset, "version" | "formulas" | "changedBy" | "createdAt" | "changeNote">): void {
    this.formulas = { ...ruleset.formulas };
    this.version = ruleset.version;
    const last = this.history[this.history.length - 1];
    if (last && last.version === ruleset.version && last.changedBy === ruleset.changedBy) {
      return;
    }
    this.history.push({
      version: ruleset.version,
      changedBy: ruleset.changedBy,
      at: ruleset.createdAt,
      changeNote: ruleset.changeNote,
    });
    // 阶段五长局优化：保留最新 50 条版本历史，避免长局规则版本无界膨胀
    if (this.history.length > 50) {
      this.history = this.history.slice(-50);
    }
  }

  /** 插件覆写入口（阶段 7 接 PluginRegistry；当前仅记录） */
  overrideFormula(name: StringFormulaKey, expression: string): void {
    const next = { ...this.formulas } as Record<string, unknown>;
    next[name] = expression;
    this.formulas = next as unknown as RuleFormulas;
    this.version += 1;
    this.history.push({ version: this.version, changedBy: "plugin", at: Date.now(), changeNote: `覆写 ${name}` });
    if (this.history.length > 50) {
      this.history = this.history.slice(-50);
    }
  }

  /**
   * 按名称覆写并返回旧表达式（插件扩展点用；停用时以旧值还原）。
   * 仅适用于字符串型公式字段。
   */
  overrideByName(name: string, expression: string): { previous: string } {
    const next = { ...this.formulas } as Record<string, unknown>;
    const previous = String(next[name] ?? "");
    next[name] = expression;
    this.formulas = next as unknown as RuleFormulas;
    this.version += 1;
    this.history.push({ version: this.version, changedBy: "plugin", at: Date.now(), changeNote: `覆写 ${name}` });
    if (this.history.length > 50) {
      this.history = this.history.slice(-50);
    }
    return { previous };
  }

  /** 表达式型公式 */
  getFormula(name: StringFormulaKey): string {
    return this.formulas[name];
  }

  /** 数值型公式字段 */
  getNumericFormula(name: NumericFormulaKey): number {
    return this.formulas[name];
  }

  getFormulas(): RuleFormulas {
    return { ...this.formulas };
  }

  getVersion(): number {
    return this.version;
  }

  getHistory(): RulesetVersionInfo[] {
    return [...this.history];
  }

  /** 求值（表达式型公式字段） */
  evaluate(name: StringFormulaKey, scope: FormulaScope): number {
    return formulaEvaluator.evaluate(this.getFormula(name), scope);
  }

  /** 公式引用的变量（供上下文构建与校验） */
  variablesOf(name: StringFormulaKey): string[] {
    return formulaEvaluator.variables(this.getFormula(name));
  }
}

export const formulaRegistry = new FormulaRegistry();
