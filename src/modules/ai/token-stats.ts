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
    // C14：缓存单价缺省时标为未知（undefined），不再回退到普通输入价——
    // 缓存读取通常显著低于输入价，用输入价兜底会**高估**费用；缺价即未知，不虚构。
    cachedInput: per1k(profile.cachedInputPrice, usage.cachedReadTokens),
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
  cacheReadReportedInputTokens: number;
  cacheWriteReportedInputTokens: number;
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
    cacheReadReportedInputTokens: 0,
    cacheWriteReportedInputTokens: 0,
    providerReportsCache: false,
    cost: { currency: "USD", known: false },
  };
  for (const log of logs) {
    totals.promptTokens += log.usage.promptTokens ?? 0;
    totals.completionTokens += log.usage.completionTokens ?? 0;
    totals.cachedReadTokens += log.usage.cachedReadTokens ?? 0;
    totals.cachedWriteTokens += log.usage.cachedWriteTokens ?? 0;
    // C14：读/写命中各自的分母只在供应商明确报告对应字段时累加，互不重复计入；
    // 移除此前多余的「合并缓存输入」累加器（与读/写分母重复统计同一 promptTokens，且从未被消费）。
    if (log.usage.cachedReadTokens !== undefined) totals.cacheReadReportedInputTokens += log.usage.promptTokens ?? 0;
    if (log.usage.cachedWriteTokens !== undefined) totals.cacheWriteReportedInputTokens += log.usage.promptTokens ?? 0;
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

/** 用量面板汇总（按 token 口径，不做费用换算） */
export interface UsageSummary {
  requests: number;
  success: number;
  failed: number;
  aborted: number;
  promptTokens: number;
  completionTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  /** 供应商报告过缓存字段 */
  providerReportsCache: boolean;
  /** 缓存读取 / 总输入（供应商未报告缓存字段时为 null） */
  cacheHitRate: number | null;
  /** 缓存写入 / 总输入（供应商未报告缓存字段时为 null） */
  cacheWriteRate: number | null;
  cacheNote: string;
  /** 最近一次调用（无记录为 null） */
  last: {
    at: number;
    modelName: string;
    status: RequestLog["status"];
    durationMs: number;
    promptTokens: number;
    completionTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
    errorType?: string;
    timeToFirstTokenMs?: number;
    generationDurationMs?: number;
    tokensPerSecond?: number;
  } | null;
}

/**
 * 汇总请求日志（用量面板用）：
 * 复用 `aggregateUsage`（token 口径）与 `cacheHitRates`（命中率口径，未报告缓存字段时不误报为 0），
 * 另按状态分桶并摘出最近一次调用。
 */
export function summarizeUsage(logs: RequestLog[]): UsageSummary {
  const totals = aggregateUsage(logs);
  const rates = cacheHitRates(totals);
  const cacheWriteRate = !totals.providerReportsCache || totals.cacheWriteReportedInputTokens === 0
    ? null
    : totals.cachedWriteTokens / totals.cacheWriteReportedInputTokens;
  let success = 0;
  let failed = 0;
  let aborted = 0;
  for (const log of logs) {
    if (log.status === "success") success += 1;
    else if (log.status === "aborted") aborted += 1;
    else failed += 1;
  }
  const latest = logs.reduce<RequestLog | null>((best, log) => (!best || log.createdAt > best.createdAt ? log : best), null);
  return {
    requests: totals.requests,
    success,
    failed,
    aborted,
    promptTokens: totals.promptTokens,
    completionTokens: totals.completionTokens,
    cachedReadTokens: totals.cachedReadTokens,
    cachedWriteTokens: totals.cachedWriteTokens,
    providerReportsCache: totals.providerReportsCache,
    cacheHitRate: rates.tokenRate,
    cacheWriteRate,
    cacheNote: rates.note,
    last: latest
      ? {
          at: latest.createdAt,
          modelName: latest.modelName,
          status: latest.status,
          durationMs: latest.durationMs,
          promptTokens: latest.usage.promptTokens ?? 0,
          completionTokens: latest.usage.completionTokens ?? 0,
          cachedReadTokens: latest.usage.cachedReadTokens ?? 0,
          cachedWriteTokens: latest.usage.cachedWriteTokens ?? 0,
          errorType: latest.errorType,
          timeToFirstTokenMs: latest.timeToFirstTokenMs,
          generationDurationMs: latest.generationDurationMs,
          // C14：generationDurationMs 为 0/undefined 时返回 undefined，避免除零得 Infinity。
          tokensPerSecond: latest.generationDurationMs !== undefined && latest.generationDurationMs > 0 && latest.usage.completionTokens !== undefined
            ? latest.usage.completionTokens / (latest.generationDurationMs / 1000)
            : undefined,
        }
      : null,
  };
}

/** 缓存命中口径（调试面板） */
export function cacheHitRates(totals: UsageTotals): {
  tokenRate: number | null;
  note: string;
} {
  if (!totals.providerReportsCache) {
    return { tokenRate: null, note: "供应商未返回缓存字段，命中率未知" };
  }
  if (totals.cacheReadReportedInputTokens === 0) return { tokenRate: null, note: "供应商未提供可核算的缓存读取统计，命中率未知" };
  return {
    tokenRate: totals.cachedReadTokens / totals.cacheReadReportedInputTokens,
    note: `缓存读取 ${totals.cachedReadTokens} / 已报告缓存读取统计的输入 ${totals.cacheReadReportedInputTokens} tokens；其余请求未知`,
  };
}
