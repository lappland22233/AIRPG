/**
 * 检索引擎：五维加权评分 + TopK + 可解释结果（调试面板"为什么检索到这些记忆"）。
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
): RetrievalHit["breakdown"] {
  // 相关性：关键词命中比例（查询 token 中命中该记忆的比例）
  const queryTokens = InvertedIndex.tokenize(query.keywords.join(" "));
  const hits = keywordHits.get(memory.id) ?? 0;
  const relevance = queryTokens.length > 0 ? Math.min(1, hits / Math.max(3, queryTokens.length * 0.3)) : 0;

  // 重要性：连续值
  const importance = Math.min(1, Math.max(0, memory.importance));

  // validFrom 与 currentWorldTime 均为世界时间（分钟）。旧调用者未提供时使用中性分数。
  const recency = query.currentWorldTime === undefined ? 0.5
    : 1 - normalize01(Math.max(0, query.currentWorldTime - memory.validFrom), 0, 60 * 24 * 30);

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

export function retrieve(
  index: MemoryIndex,
  query: RetrievalQuery,
  weights: RetrievalWeights = DEFAULT_WEIGHTS,
): RetrievalResult {
  const startedAt = Date.now();
  const keywordHits = index.keywordSearch(query.keywords);
  const candidates = index.candidates(query);
  const excluded: RetrievalResult["excluded"] = [];

  const scored: RetrievalHit[] = [];
  for (const memory of candidates) {
    if (memory.status !== "active") {
      excluded.push({ memoryId: memory.id, reason: `状态为 ${memory.status}` });
      continue;
    }
    if (query.currentWorldTime !== undefined && memory.validUntil !== undefined && memory.validUntil <= query.currentWorldTime) {
      excluded.push({ memoryId: memory.id, reason: "已过有效期" });
      continue;
    }
    const breakdown = scoreMemory(memory, query, keywordHits, weights);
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
