import { describe, expect, it } from "vitest";
import {
  ContextCacheManager,
  ProviderCacheTracker,
  cacheParamsFor,
  contextCacheKey,
} from "@/modules/ai/cache-manager";
import { aggregateUsage, cacheHitRates, estimateCost } from "@/modules/ai/token-stats";
import type { ModelProfile, RequestLog } from "@/types/ai";

const profile = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  id: "p", providerId: "openai-compatible", modelName: "m",
  supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: false,
  currency: "USD", ...overrides,
});

const log = (usage: RequestLog["usage"], cost?: RequestLog["estimatedCost"]): RequestLog => ({
  id: "l", requestId: "r", worldId: "w", timelineId: "main", providerId: "p", modelName: "m",
  promptVersion: "v1", usage, durationMs: 100, status: "success", retryCount: 0, createdAt: 0,
  estimatedCost: cost,
});

describe("本地上下文缓存", () => {
  const keyInput = {
    worldId: "w1", timelineId: "main", stateVersion: 10, locationId: "loc-1",
    questIds: ["q1"], characterIds: ["c1"], rulesetVersion: 1, memoryIndexVersion: 3, promptVersion: "v1",
  };

  it("缓存键包含全部依赖维度", () => {
    const key = contextCacheKey(keyInput);
    expect(key).toContain("w1");
    expect(key).toContain("seq10");
    expect(key).toContain("loc loc-1".replace(" ", ""));
    expect(key).toContain("r1");
    expect(key).toContain("m3");
    expect(key).toContain("v1");
  });

  it("任一依赖变化 → 键变化（缓存失效）", () => {
    const base = contextCacheKey(keyInput);
    expect(contextCacheKey({ ...keyInput, stateVersion: 11 })).not.toBe(base);
    expect(contextCacheKey({ ...keyInput, locationId: "loc-2" })).not.toBe(base);
    expect(contextCacheKey({ ...keyInput, rulesetVersion: 2 })).not.toBe(base);
    expect(contextCacheKey({ ...keyInput, memoryIndexVersion: 4 })).not.toBe(base);
    expect(contextCacheKey({ ...keyInput, promptVersion: "v2" })).not.toBe(base);
    expect(contextCacheKey({ ...keyInput, questIds: ["q1", "q2"] })).not.toBe(base);
  });

  it("命中/未命中统计与 LRU 淘汰", () => {
    const cache = new ContextCacheManager(2);
    cache.set("k1", [{ role: "system", content: "a" }]);
    expect(cache.get("k1")).toHaveLength(1);
    expect(cache.get("k2")).toBeNull();
    cache.set("k2", []);
    cache.set("k3", []); // 淘汰 k1
    expect(cache.get("k1")).toBeNull();
    const stats = cache.stats();
    expect(stats.hits).toBe(1);
    expect(stats.misses).toBe(2);
    expect(stats.invalidations).toBe(1);
  });

  it("世界维度失效", () => {
    const cache = new ContextCacheManager();
    cache.set("w1|main|...", []);
    cache.set("w2|main|...", []);
    cache.invalidateWorld("w1");
    expect(cache.get("w1|main|...")).toBeNull();
    expect(cache.get("w2|main|...")).not.toBeNull();
  });
});

describe("供应商缓存统计", () => {
  it("命中率口径：缓存读取 / 总输入", () => {
    const tracker = new ProviderCacheTracker();
    tracker.record({ promptTokens: 1000, completionTokens: 100, cachedReadTokens: 800, cachedWriteTokens: 200 });
    const summary = tracker.summary();
    expect(summary.readHitRate).toBeCloseTo(0.8);
    expect(summary.providerReportsCache).toBe(true);
  });

  it("供应商未提供缓存字段 → 命中率为 null（未知，不虚构）", () => {
    const tracker = new ProviderCacheTracker();
    tracker.record({ promptTokens: 500, completionTokens: 50 });
    const summary = tracker.summary();
    expect(summary.readHitRate).toBeNull();
    expect(summary.providerReportsCache).toBe(false);
  });

  it("缓存参数按能力透传", () => {
    expect(cacheParamsFor({ supportsCaching: true, cacheParams: { prompt_cache_key: "k" } })).toEqual({ prompt_cache_key: "k" });
    expect(cacheParamsFor({ supportsCaching: "unknown" })).toEqual({});
    expect(cacheParamsFor({ supportsCaching: false })).toEqual({});
  });
});

describe("Token 与费用统计", () => {
  it("价格未配置 → known=false（不得显示为 0）", () => {
    const cost = estimateCost({ promptTokens: 1000, completionTokens: 200 }, profile());
    expect(cost.known).toBe(false);
    expect(cost.input).toBeUndefined();
  });

  it("区分普通输入、缓存输入与输出", () => {
    const cost = estimateCost(
      { promptTokens: 1000, completionTokens: 200, cachedReadTokens: 600, cachedWriteTokens: 100 },
      profile({ inputPrice: 0.01, outputPrice: 0.03, cachedInputPrice: 0.002 }),
    );
    expect(cost.known).toBe(true);
    expect(cost.input).toBeCloseTo(0.004); // (1000-600)/1000 * 0.01
    expect(cost.cachedInput).toBeCloseTo(0.0012); // 600/1000 * 0.002
    expect(cost.output).toBeCloseTo(0.006); // 200/1000 * 0.03
  });

  it("汇总与命中口径", () => {
    const totals = aggregateUsage([
      log({ promptTokens: 1000, completionTokens: 100, cachedReadTokens: 500 }, { input: 0.005, cachedInput: 0.001, output: 0.003, currency: "USD", known: true }),
      log({ promptTokens: 500, completionTokens: 50 }, { currency: "USD", known: false }),
    ]);
    expect(totals.requests).toBe(2);
    expect(totals.cachedReadTokens).toBe(500);
    expect(totals.cost.known).toBe(true);
    const rates = cacheHitRates(totals);
    expect(rates.tokenRate).toBeCloseTo(500 / 1000); // 只计算供应商明确报告缓存字段的输入
  });

  it("只报告缓存写入时，不把未知读取率显示为0", () => {
    const totals = aggregateUsage([log({ promptTokens: 1000, cachedWriteTokens: 500 })]);
    expect(cacheHitRates(totals).tokenRate).toBeNull();
  });
  it("供应商无缓存字段时命中口径为未知", () => {
    const totals = aggregateUsage([log({ promptTokens: 100, completionTokens: 10 })]);
    expect(cacheHitRates(totals).tokenRate).toBeNull();
    expect(cacheHitRates(totals).note).toContain("未知");
  });
});
