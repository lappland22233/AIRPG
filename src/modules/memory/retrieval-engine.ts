/**
 * 检索引擎：五维加权评分 + TopK + 可解释结果（调试面板“为什么检索到这些记忆”）。
 * score = 0.30×relevance + 0.25×importance + 0.20×recency + 0.15×causalRelevance + 0.10×entityMatch
 */

import type { MemoryRecord, RetrievalHit, RetrievalQuery, RetrievalResult, RetrievalWeights } from "@/types";
import type { MemoryIndex } from "./memory-index";
import { InvertedIndex } from "./inverted-index";

export const DEFAULT_WEIGHTS: RetrievalWeights = {
  relevance: 0.3,
  importance: 0.25,
  recency: 0.2,
  causalRelevance: 0.15,
  entityMatch: 0.1,
};

function normalize01(value: number, min: number, max: number): number {
  if (max <= min) return 0;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

export function scoreMemory(
  memory: MemoryRecord,
  query: RetrievalQuery,
  keywordHits: Map<string, number>,
  weights: RetrievalWeights,
  /** 预计算的唯一查询 token 数（避免每次重新分词） */
  uniqueQueryTokenCount?: number,
): RetrievalHit["breakdown"] {
  // 相关性：唯一 token 覆盖率（防中文 bigram 饱和）
  const queryTokenCount = uniqueQueryTokenCount ?? new Set(InvertedIndex.tokenize(query.keywords.join(" "))).size;
  const hits = keywordHits.get(memory.id) ?? 0;
  const relevance = queryTokenCount > 0 ? Math.min(1, hits / Math.max(2, queryTokenCount * 0.4)) : 0;

  // 重要性：连续值
  const importance = Math.min(1, Math.max(0, memory.importance));

  // recency：自适应窗口（根据索引中记忆的 validFrom 范围动态调整，而非固定 30 天）
  let recency: number;
  if (query.currentWorldTime === undefined) {
    recency = 0.5;
  } else {
    const age = Math.max(0, query.currentWorldTime - memory.validFrom);
    // 自适应窗口：以查询中提供的 adaptiveRecencyWindow 为准，缺省 30 天
    const window = query.adaptiveRecencyWindow ?? (60 * 24 * 30);
    recency = 1 - normalize01(age, 0, window);
  }

  // 因果相关：与当前场景实体/任务的关联（同主体或同任务）
  const sceneIds = new Set([...query.entityIds, ...query.questIds, ...query.locationIds]);
  const causalRelevance =
    memory.subjectIds.some((id) => sceneIds.has(id)) || memory.relatedEntityIds.some((id) => sceneIds.has(id)) ? 1 : 0;

  // 实体匹配：主体/关联实体与查询实体的交集比例
  const memoryEntities = new Set([...memory.subjectIds, ...memory.relatedEntityIds]);
  const queryEntities = new Set(query.entityIds);
  let matched = 0;
  for (const id of queryEntities) if (memoryEntities.has(id)) matched += 1;
  const entityMatch = queryEntities.size > 0 ? matched / queryEntities.size : 0;

  return { relevance, importance, recency, causalRelevance, entityMatch };
}

export function memoryVisibilityIssue(
  memory: MemoryRecord,
  query: Pick<RetrievalQuery, "worldId" | "timelineId" | "currentSeq" | "currentWorldTime">,
): string | undefined {
  if (memory.worldId !== query.worldId || memory.timelineId !== query.timelineId) return "不属于当前时间线";
  if (memory.status !== "active") return `状态为 ${memory.status}`;
  if (query.currentSeq !== undefined && memory.sourceSeq !== undefined && memory.sourceSeq > query.currentSeq) {
    return `来源事件 seq(${memory.sourceSeq}) 超过当前 seq(${query.currentSeq})`;
  }
  if (query.currentWorldTime !== undefined) {
    if (memory.validUntil !== undefined && memory.validUntil <= query.currentWorldTime) return "已过有效期";
  }
  return undefined;
}

export function retrieve(
  index: MemoryIndex,
  query: RetrievalQuery,
  weights: RetrievalWeights = DEFAULT_WEIGHTS,
): RetrievalResult {
  const startedAt = Date.now();
  // 分词一次，复用于 keywordHits 和 scoreMemory
  const queryTokens = InvertedIndex.tokenize(query.keywords.join(" "));
  const uniqueTokenCount = new Set(queryTokens).size;
  const keywordHits = index.keywordSearch(query.keywords);
  // candidates 复用 keywordHits（不重复查询倒排索引）
  const candidates = index.candidatesWithHits(query, keywordHits);
  const excluded: RetrievalResult["excluded"] = [];

  // 自适应 recency 窗口：取索引中记忆 validFrom 的范围
  const allMemories = index.all();
  let adaptiveWindow = 60 * 24 * 30; // 默认 30 天
  if (allMemories.length > 1 && query.currentWorldTime !== undefined) {
    const minValidFrom = Math.min(...allMemories.map((m) => m.validFrom));
    const span = Math.max(1, query.currentWorldTime - minValidFrom);
    adaptiveWindow = Math.max(60 * 24 * 7, Math.min(60 * 24 * 365, span * 1.2));
  }

  const scored: RetrievalHit[] = [];
  for (const memory of candidates) {
    const reason = memoryVisibilityIssue(memory, query);
    if (reason) {
      excluded.push({ memoryId: memory.id, reason });
      continue;
    }
    const breakdown = scoreMemory(memory, { ...query, adaptiveRecencyWindow: adaptiveWindow }, keywordHits, weights, uniqueTokenCount);
    const score =
      weights.relevance * breakdown.relevance +
      weights.importance * breakdown.importance +
      weights.recency * breakdown.recency +
      weights.causalRelevance * breakdown.causalRelevance +
      weights.entityMatch * breakdown.entityMatch;
    scored.push({ memory, score, breakdown });
  }

  scored.sort((a, b) => b.score - a.score);
  const hits = scored.slice(0, query.topK);
  // 被 TopK 截断的记为排除原因
  for (const rest of scored.slice(query.topK)) {
    excluded.push({ memoryId: rest.memory.id, reason: `分数低于 TopK 阈值（${rest.score.toFixed(3)}）` });
  }

  return {
    hits,
    excluded,
    durationMs: Date.now() - startedAt,
    scannedCount: candidates.length,
  };
}
