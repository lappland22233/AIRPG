/**
 * AI 用量查询服务：把请求日志按「世界 + 时间线」聚合成面板可直接渲染的 token 统计。
 *
 * 口径说明：
 * - 数据源是持久化的请求日志（`requestLogs`），因此**刷新页面/回档后数字仍然一致**；
 * - 汇总本机仍保留的全部调用记录；记录总量按 20 MB 字节预算自动清理最早条目；
 * - 崩溃/中断的调用没有日志（浏览器强杀）；失败的调用有日志但不带 usage（供应商未返回）；
 * - 只做 token 统计，不做费用换算（价格由用户与供应商约定，未配置价格时不误报为 0）。
 */

import type { RequestDiagnostics, RequestLog, TokenUsage } from "@/types/ai";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { agentQueryCache, agentPrefixCache } from "./agent-cache";
import { summarizeUsage, type UsageSummary } from "./token-stats";

/**
 * 单次用量报告最多扫描的请求日志条数（C9）。
 * 旧实现用 Number.MAX_SAFE_INTEGER 一次性拉取全世界日志，世界长寿时会拖慢面板甚至 OOM；
 * 改为最近 N 条 + truncated 真实标记（面板据此提示「仅统计最近 N 条」）。
 */
const USAGE_SCAN_LIMIT = 2000;

export interface UsageBreakdownRow {
  modelName: string;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  cachedReadTokens: number;
}

export interface UsageReport extends UsageSummary {
  cacheReportingCoverage: number | null;
  usageReportingCoverage: number | null;
  localQueryCacheHitRate: number | null;
  localPrefixCacheHitRate: number | null;
  agentTurns: Array<{ runId: string; requests: number; toolCalls: number; promptTokens: number; completionTokens: number; elapsedMs: number }>;

  /** 按模型分组的 token 消耗（调用次数降序） */
  byModel: UsageBreakdownRow[];
  /** 平均请求总耗时；全世界范围下可跨分支对比 */
  averageDurationMs: number | null;
  /** 供应商流式响应实际记录到的平均首 token 时间 */
  averageTimeToFirstTokenMs: number | null;
  /** 有供应商输出 token 和流式耗时的请求平均速度 */
  averageTokensPerSecond: number | null;
  scope: "timeline" | "world";
  /** 最近若干次调用明细（时间降序，供面板展开查看） */
  recent: Array<{
    id: string;
    at: number;
    modelName: string;
    timelineId: string;
    status: RequestLog["status"];
    durationMs: number;
    timeToFirstTokenMs?: number;
    generationDurationMs?: number;
    tokensPerSecond?: number;
    retryCount: number;
    agentRunId?: string;
    agentStep?: number;
    agentProtocol?: string;
    usage: TokenUsage;
    diagnostics?: RequestDiagnostics;
    errorMessageSanitized?: string;
    errorType?: string;
  }>;
  /** 本次统计实际扫描的日志条数（用于展示「仅最近 N 条」的口径） */
  scanned: number;
  /** 是否已触达扫描上限（提示可能还有更早的调用未计入） */
  truncated: boolean;
}

/** 读取并把请求日志聚合成本局用量报告 */
export async function loadUsageReport(
  worldId: string,
  timelineId: string,
  options: { recentLimit?: number; scope?: "timeline" | "world" } = {},
): Promise<UsageReport> {
  const scope = options.scope ?? "timeline";
  const scannedLogs = await requestLogsRepository.recent(worldId, USAGE_SCAN_LIMIT);
  const scanTruncated = scannedLogs.length >= USAGE_SCAN_LIMIT;
  const logs = scope === "world" ? scannedLogs : scannedLogs.filter((log) => log.timelineId === timelineId);
  const summary = summarizeUsage(logs);
  const average = (values: Array<number | undefined>): number | null => {
    const usable = values.filter((value): value is number => value !== undefined && Number.isFinite(value));
    return usable.length ? usable.reduce((sum, value) => sum + value, 0) / usable.length : null;
  };
  const speeds = logs.map((log) => log.generationDurationMs && log.usage.completionTokens !== undefined
    ? log.usage.completionTokens / (log.generationDurationMs / 1000)
    : undefined);

  const modelMap = new Map<string, UsageBreakdownRow>();
  for (const log of logs) {
    const row = modelMap.get(log.modelName) ?? {
      modelName: log.modelName,
      requests: 0,
      promptTokens: 0,
      completionTokens: 0,
      cachedReadTokens: 0,
    };
    row.requests += 1;
    row.promptTokens += log.usage.promptTokens ?? 0;
    row.completionTokens += log.usage.completionTokens ?? 0;
    row.cachedReadTokens += log.usage.cachedReadTokens ?? 0;
    modelMap.set(log.modelName, row);
  }

  const recent = [...logs]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, options.recentLimit ?? 50)
    .map((log) => ({
      id: log.id,
      at: log.createdAt,
      modelName: log.modelName,
      timelineId: log.timelineId,
      status: log.status,
      durationMs: log.durationMs,
      timeToFirstTokenMs: log.timeToFirstTokenMs,
      generationDurationMs: log.generationDurationMs,
      tokensPerSecond: log.generationDurationMs !== undefined && log.generationDurationMs > 0 && log.usage.completionTokens !== undefined
        ? log.usage.completionTokens / (log.generationDurationMs / 1000)
        : undefined,
      retryCount: log.retryCount ?? 0,
      agentRunId: log.agentRunId, agentStep: log.agentStep, agentProtocol: log.agentProtocol,
      usage: log.usage,
      diagnostics: log.diagnostics,
      errorMessageSanitized: log.errorMessageSanitized,
      errorType: log.errorType,
    }));

  const turns = new Map<string, UsageReport["agentTurns"][number]>();
  for (const log of logs) {
    if (!log.agentRunId) continue;
    const row = turns.get(log.agentRunId) ?? { runId: log.agentRunId, requests: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, elapsedMs: 0 };
    row.requests++; row.toolCalls += log.toolCalls ?? 0;
    row.promptTokens += log.usage.promptTokens ?? 0; row.completionTokens += log.usage.completionTokens ?? 0;
    row.elapsedMs = Math.max(row.elapsedMs, log.agentElapsedMs ?? log.durationMs);
    turns.set(log.agentRunId, row);
  }
  return {
    ...summary,
    cacheReportingCoverage: logs.length ? logs.filter(l => l.usage.promptTokens !== undefined && (l.usage.cachedReadTokens !== undefined || l.usage.cachedWriteTokens !== undefined)).length / logs.length : null,
    usageReportingCoverage: logs.length ? logs.filter(l => l.usage.promptTokens !== undefined && l.usage.completionTokens !== undefined).length / logs.length : null,
    localQueryCacheHitRate: agentQueryCache.stats().hitRate, localPrefixCacheHitRate: agentPrefixCache.stats().hitRate,
    agentTurns: [...turns.values()],
    byModel: [...modelMap.values()].sort((a, b) => b.requests - a.requests || b.promptTokens - a.promptTokens),
    averageDurationMs: average(logs.map((log) => log.durationMs)),
    averageTimeToFirstTokenMs: average(logs.map((log) => log.timeToFirstTokenMs)),
    averageTokensPerSecond: average(speeds),
    scope,
    recent,
    scanned: logs.length,
    truncated: scanTruncated,
  };
}

/** 用量面板口径说明 */
export const USAGE_SCAN_NOTE = "统计当前仍保留的全部调用记录；达到 20 MB 上限后自动清理最早记录，失败调用若无供应商用量返回则不计 token。";
