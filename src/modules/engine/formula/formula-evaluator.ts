/**
 * 公式求值器：变量表 + 函数白名单。未定义变量取 0 并记录（不抛错，便于宽容求值），
 * 但 parseFormula 已在语法层禁止一切非白名单函数。
 */

import { collectVariables, parseFormula, type FormulaNode } from "./formula-parser";

export type FormulaScope = Record<string, number>;

export class FormulaEvaluator {
  private readonly cache = new Map<string, FormulaNode>();

  private ast(expression: string): FormulaNode {
    let node = this.cache.get(expression);
    if (!node) {
      node = parseFormula(expression);
      this.cache.set(expression, node);
    }
    return node;
  }

  evaluate(expression: string, scope: FormulaScope): number {
    return this.evalNode(this.ast(expression), scope);
  }

  /** 公式引用的变量（解析后） */
  variables(expression: string): string[] {
    return collectVariables(this.ast(expression));
  }

  private evalNode(node: FormulaNode, scope: FormulaScope): number {
    switch (node.kind) {
      case "number":
        return node.value;
      case "variable":
        return scope[node.name] ?? 0;
      case "unary":
        return node.op === "-" ? -this.evalNode(node.operand, scope) : this.evalNode(node.operand, scope);
      case "binary": {
        const left = this.evalNode(node.left, scope);
        const right = this.evalNode(node.right, scope);
        switch (node.op) {
          case "+":
            return left + right;
          case "-":
            return left - right;
          case "*":
            return left * right;
          case "/":
            return right === 0 ? 0 : left / right;
          case "^":
            return Math.pow(left, right);
        }
        break;
      }
      case "call": {
        const args = node.args.map((a) => this.evalNode(a, scope));
        switch (node.name) {
          case "min":
            return Math.min(...args);
          case "max":
            return Math.max(...args);
          case "clamp":
            return args.length === 3 ? Math.min(Math.max(args[0], args[1]), args[2]) : args[0];
          case "floor":
            return Math.floor(args[0]);
          case "ceil":
            return Math.ceil(args[0]);
          case "abs":
            return Math.abs(args[0]);
          case "round":
            return Math.round(args[0]);
        }
        break;
      }
    }
    throw new Error(`无法求值的节点：${JSON.stringify(node)}`);
  }
}

export const formulaEvaluator = new FormulaEvaluator();
