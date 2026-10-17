/**
 * Token 与费用统计：区分普通输入、缓存输入与输出。
 * 价格未配置时 known=false（显示"未知"），不得显示为 0。
 */

import type { ModelProfile, RequestLog, TokenUsage } from "@/types/ai";

export interface CostEstimate {
  input?: number;
  cachedInput?: number;
  output?: number;
  currency: string;
  /** false = 价格未知 */
  known: boolean;
}

/** 估算单次请求费用（每 1K tokens 单价） */
export function estimateCost(usage: TokenUsage, profile: ModelProfile): CostEstimate {
  const hasAnyPrice = profile.inputPrice !== undefined || profile.outputPrice !== undefined || profile.cachedInputPrice !== undefined;
  if (!hasAnyPrice) {
    return { currency: profile.currency, known: false };
  }
  const per1k = (price: number | undefined, tokens: number | undefined): number | undefined => {
    if (price === undefined || tokens === undefined) return undefined;
    return (price * tokens) / 1000;
  };
  // 缓存读取 token 不计入普通输入（供应商分别计费）
  const plainInputTokens = usage.promptTokens !== undefined && usage.cachedReadTokens !== undefined
    ? Math.max(0, usage.promptTokens - usage.cachedReadTokens)
    : usage.promptTokens;
  return {
    input: per1k(profile.inputPrice, plainInputTokens),
    cachedInput: per1k(profile.cachedInputPrice ?? profile.inputPrice, usage.cachedReadTokens),
    output: per1k(profile.outputPrice, usage.completionTokens),
    currency: profile.currency,
    known: true,
  };
}

/** 汇总多次请求 */
export interface UsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  /** 供应商报告过缓存字段 */
  providerReportsCache: boolean;
  cost: CostEstimate;
}

export function aggregateUsage(logs: RequestLog[]): UsageTotals {
  const totals: UsageTotals = {
    requests: logs.length,
    promptTokens: 0,
    completionTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
    providerReportsCache: false,
    cost: { currency: "USD", known: false },
  };
  for (const log of logs) {
    totals.promptTokens += log.usage.promptTokens ?? 0;
    totals.completionTokens += log.usage.completionTokens ?? 0;
    totals.cachedReadTokens += log.usage.cachedReadTokens ?? 0;
    totals.cachedWriteTokens += log.usage.cachedWriteTokens ?? 0;
    if (log.usage.cachedReadTokens !== undefined || log.usage.cachedWriteTokens !== undefined) {
      totals.providerReportsCache = true;
    }
  }
  // 费用汇总：任一请求价格已知即可汇总（货币以首个已知者为准）
  const known = logs.filter((l) => l.estimatedCost?.known);
  if (known.length > 0) {
    const currency = known[0].estimatedCost!.currency;
    totals.cost = {
      input: known.reduce((sum, l) => sum + (l.estimatedCost?.input ?? 0), 0),
      cachedInput: known.reduce((sum, l) => sum + (l.estimatedCost?.cachedInput ?? 0), 0),
      output: known.reduce((sum, l) => sum + (l.estimatedCost?.output ?? 0), 0),
      currency,
      known: true,
    };
  }
  return totals;
}

/** 缓存命中口径（调试面板） */
export function cacheHitRates(totals: UsageTotals): {
  tokenRate: number | null;
  note: string;
} {
  if (!totals.providerReportsCache) {
    return { tokenRate: null, note: "供应商未返回缓存字段，命中率未知" };
  }
  if (totals.promptTokens === 0) return { tokenRate: null, note: "无输入 Token 记录" };
  return {
    tokenRate: totals.cachedReadTokens / totals.promptTokens,
    note: `缓存读取 ${totals.cachedReadTokens} / 总输入 ${totals.promptTokens} tokens`,
  };
}
