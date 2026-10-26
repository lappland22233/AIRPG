/**
 * 缓存管理：
 * 1) 本地上下文缓存（避免重复序列化/检索）——键含世界/时间线/状态版本/
 *    地点/任务/角色/规则版本/记忆索引版本/Prompt 版本，任一变化即失效。
 * 2) 供应商 Prompt 缓存能力适配与统计（命中口径：缓存读取 Token / 总输入 Token）。
 * 注意：本地缓存 ≠ 供应商 Prompt 缓存；供应商未提供缓存字段时显示"未知"。
 */

import type { PromptMessage } from "./prompt-builder";
import type { ProviderCacheConfig, TokenUsage } from "@/types/ai";

export interface ContextCacheKeyInput {
  worldId: string;
  timelineId: string;
  /** 状态版本：最后事件 seq（状态变化即失效） */
  stateVersion: number;
  locationId: string;
  questIds: string[];
  characterIds: string[];
  rulesetVersion: number;
  memoryIndexVersion: number;
  promptVersion: string;
  /**
   * 以下三项会进入 messages 正文，必须进键（P2-9）：
   * 同 seq 下不同玩家行动 / 不同导演指令 / 插件补充提示词都不能复用同一份上下文。
   */
  actionType?: string;
  /** 完整 messages 的指纹，包含行动参数/目标、历史窗口、世界草稿与输出限制。 */
  contextHash?: string;
  directorDirective?: string;
  promptAddendum?: string;
  /** 通道（2026-10-20 拆分）：旁白与对白不能共用同一条上下文缓存 */
  channel?: "narration" | "dialogue" | "interaction" | "combined";
  /** 对白通道依赖本轮旁白正文：旁白变了，对白上下文必须失效 */
  narrationHash?: string;
  /** 对白通道的声音卡包含每个 NPC 最近三条台词：台词窗口变化也要失效 */
  recentLinesHash?: string;
}

export function contextCacheKey(input: ContextCacheKeyInput): string {
  return [
    input.channel ?? "combined",
    input.worldId,
    input.timelineId,
    `seq${input.stateVersion}`,
    `loc${input.locationId}`,
    `q${[...input.questIds].sort().join(",")}`,
    `c${[...input.characterIds].sort().join(",")}`,
    `r${input.rulesetVersion}`,
    `m${input.memoryIndexVersion}`,
    input.promptVersion,
    `a${input.actionType ?? ""}`,
    `x${input.contextHash ?? ""}`,
    `d${input.directorDirective ?? ""}`,
    `p${input.promptAddendum ?? ""}`,
    `n${input.narrationHash ?? ""}`,
    `v${input.recentLinesHash ?? ""}`,
  ].join("|");
}

interface CacheEntry {
  messages: PromptMessage[];
  createdAt: number;
}

export class ContextCacheManager {
  private readonly cache = new Map<string, CacheEntry>();
  private hits = 0;
  private misses = 0;
  private invalidations = 0;
  private readonly maxEntries: number;

  constructor(maxEntries = 50) {
    this.maxEntries = maxEntries;
  }

  get(key: string): PromptMessage[] | null {
    const entry = this.cache.get(key);
    if (!entry) {
      this.misses += 1;
      return null;
    }
    // LRU：命中后移到最后
    this.cache.delete(key);
    this.cache.set(key, entry);
    this.hits += 1;
    return entry.messages;
  }

  set(key: string, messages: PromptMessage[]): void {
    if (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
        this.invalidations += 1;
      }
    }
    this.cache.set(key, { messages, createdAt: Date.now() });
  }

  /** 世界/时间线维度失效 */
  invalidateWorld(worldId: string): void {
    for (const key of [...this.cache.keys()]) {
      if (key.split("|")[1] === worldId || key.startsWith(`${worldId}|`)) {
        this.cache.delete(key);
        this.invalidations += 1;
      }
    }
  }

  clear(): void {
    this.cache.clear();
  }

  stats(): { hits: number; misses: number; invalidations: number; size: number; hitRate: number | null } {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      invalidations: this.invalidations,
      size: this.cache.size,
      hitRate: total > 0 ? this.hits / total : null,
    };
  }
}

export const contextCache = new ContextCacheManager();

/** 供应商 Prompt 缓存统计（诚实口径） */
export interface CacheUsageSummary {
  requests: number;
  totalInputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
  /** 缓存读取 Token / 总输入 Token；供应商未提供字段时为 null（未知） */
  readHitRate: number | null;
  /** 供应商是否报告过缓存字段 */
  providerReportsCache: boolean;
}

export class ProviderCacheTracker {
  private requests = 0;
  private totalInputTokens = 0;
  private cachedReadTokens = 0;
  private cachedWriteTokens = 0;
  private sawCacheFields = false;
  private readReportedInputTokens = 0;

  record(usage: TokenUsage): void {
    this.requests += 1;
    this.totalInputTokens += usage.promptTokens ?? 0;
    if (usage.cachedReadTokens !== undefined) this.readReportedInputTokens += usage.promptTokens ?? 0;
    this.cachedReadTokens += usage.cachedReadTokens ?? 0;
    this.cachedWriteTokens += usage.cachedWriteTokens ?? 0;
    if (usage.cachedReadTokens !== undefined || usage.cachedWriteTokens !== undefined) {
      this.sawCacheFields = true;
    }
  }

  summary(): CacheUsageSummary {
    return {
      requests: this.requests,
      totalInputTokens: this.totalInputTokens,
      cachedReadTokens: this.cachedReadTokens,
      cachedWriteTokens: this.cachedWriteTokens,
      readHitRate: this.readReportedInputTokens > 0 ? this.cachedReadTokens / this.readReportedInputTokens : null,
      providerReportsCache: this.sawCacheFields,
    };
  }

  reset(): void {
    this.requests = 0;
    this.totalInputTokens = 0;
    this.cachedReadTokens = 0;
    this.cachedWriteTokens = 0;
    this.sawCacheFields = false;
    this.readReportedInputTokens = 0;
  }
}

export const providerCacheTracker = new ProviderCacheTracker();

/** 供应商缓存参数适配：按能力配置决定是否透传 */
export function cacheParamsFor(config: ProviderCacheConfig): Record<string, unknown> {
  if (config.supportsCaching !== true) return {};
  return config.cacheParams ?? {};
}
