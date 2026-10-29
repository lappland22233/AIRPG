import type { AgentBudget } from "@/modules/ai/agent-runtime";
import { AiServiceError } from "@/types/ai";
/**
 * 记忆服务：提交后抽取记忆、冲突版本化、检索入口、摘要生成。
 * 这是 L3 记忆与引擎/检索之间的编排层。
 */

import { agentQueryCache } from "@/modules/ai/agent-cache";
import { uuid } from "@/db/uuid";
import type { AiConfig, GameEvent, MemoryRecord, MemoryRecordInput, RetrievalHit, RetrievalQuery, RetrievalResult, StateReader, SummaryRecord, TurnId } from "@/types";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { MemoryIndex } from "./memory-index";
import { retrieve } from "./retrieval-engine";
import { extractMemoriesFromEvents, newMemoryId } from "./memory-extractors";
import { runPluginExtractors } from "./memory-extractor-registry";
import { summarizeEvents, verifySummary } from "./summarizer";
import type { RetrievalWeights } from "@/types";
import { createEmbeddings } from "@/modules/ai/embedding-service";
import { modelNameForTask } from "@/modules/ai/ai-config-resolver";
import { generateAiEventSummary, MAX_EVENTS_PER_AI_SUMMARY } from "@/modules/ai/summary-service";

export interface MemoryCommitResult {
  created: MemoryRecord[];
  superseded: Array<{ oldId: string; newId: string }>;
}

/** Only replace another version of the same fact, never unrelated history. */
function sameFact(old: MemoryRecord, input: MemoryRecordInput): boolean {
  if (old.category !== input.category || old.factKind !== (input.factKind ?? "certain")) return false;
  const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  switch (input.category) {
    case "death":
    case "quest":
    case "promise":
    case "item":
      return input.subjectIds.length > 0 && sameIds(old.subjectIds, input.subjectIds);
    case "faction":
    case "knowledge":
      return input.subjectIds.length > 0 && sameIds(old.subjectIds, input.subjectIds)
        && sameIds(old.relatedEntityIds, input.relatedEntityIds ?? []);
    case "relationship":
      return input.subjectIds.length > 0 && sameIds(old.subjectIds, input.subjectIds)
        && old.tags[1] === input.tags?.[1];
    default:
      // Story and unknown plugin categories do not define a stable fact key.
      return false;
  }
}

export class MemoryService {
  readonly index = new MemoryIndex();
  private activeScope: { worldId: string; timelineId: string } | null = null;

  private isActiveScope(worldId: string, timelineId: string): boolean {
    return this.activeScope?.worldId === worldId && this.activeScope.timelineId === timelineId;
  }

  /** 从数据库加载索引 */
  async load(worldId: string, timelineId: string): Promise<void> {
    agentQueryCache.clear();
    this.activeScope = { worldId, timelineId };
    this.index.clear();
    const all = await memoriesRepository.byTimeline(timelineId);
    if (!this.isActiveScope(worldId, timelineId)) return;
    this.index.loadAll(all.filter((memory) => memory.worldId === worldId && memory.timelineId === timelineId));
  }

  /**
   * 提交后抽取：从新事件生成记忆并持久化。
   * 冲突处理：具有相同事实身份的 active 记忆 → 旧记忆 superseded（保留历史来源）。
   */
  async onEventsCommitted(
    worldId: string,
    timelineId: string,
    events: GameEvent[],
    readState?: StateReader,
  ): Promise<MemoryCommitResult> {
    const inputs = [
      ...extractMemoriesFromEvents(events),
      ...(readState ? runPluginExtractors(events, readState) : []),
    ];
    const created: MemoryRecord[] = [];
    const superseded: Array<{ oldId: string; newId: string }> = [];
    const timelineMemories = (await memoriesRepository.byTimeline(timelineId))
      .filter((memory) => memory.worldId === worldId && memory.timelineId === timelineId);

    for (const input of inputs) {
      // 只取代同一事实的旧版本，不能因为共有一个主体就覆盖不同事件。
      const conflicting = timelineMemories.filter(
        (m) => m.status === "active" && sameFact(m, input),
      );

      const record: MemoryRecord = {
        ...input,
        id: newMemoryId(),
        worldId,
        timelineId,
        relatedEntityIds: input.relatedEntityIds ?? [],
        confidence: input.confidence ?? 1,
        factKind: input.factKind ?? "certain",
        createdAt: Date.now(),
        status: "active",
        tags: input.tags ?? [],
      };
      await memoriesRepository.put(record);
      if (this.isActiveScope(worldId, timelineId)) this.index.add(record);
      timelineMemories.push(record);
      created.push(record);

      for (const old of conflicting) {
        if (old.id === record.id) continue;
        old.status = "superseded";
        old.supersededBy = record.id;
        old.validUntil = old.validUntil ?? record.validFrom;
        if (this.isActiveScope(worldId, timelineId)) {
          this.index.supersede(old.id, record.id, record.validFrom);
        }
        await memoriesRepository.put(old);
        superseded.push({ oldId: old.id, newId: record.id });
      }
    }

    return { created, superseded };
  }

  /** 检索（供上下文构建与记忆界面） */
  search(query: RetrievalQuery, weights?: RetrievalWeights): RetrievalResult {
    return retrieve(this.index, query, weights);
  }

  async recentSummaries(timelineId: string, limit = 2, currentSeq = Number.POSITIVE_INFINITY): Promise<SummaryRecord[]> {
    const summaries = await summariesRepository.byTimeline(timelineId);
    return summaries
      .filter((summary) => summary.toSeq <= currentSeq)
      .sort((left, right) => right.toSeq - left.toSeq)
      .slice(0, Math.max(0, limit))
      .reverse();
  }

  /** Keyword + cosine retrieval when the user has enabled AI embeddings. */
  async searchWithEmbeddings(query: RetrievalQuery, config: AiConfig, turnId?: TurnId, runtime?: { budget?: AgentBudget; signal?: AbortSignal }): Promise<RetrievalResult> {
    const startedAt = Date.now();
    const lexical = this.search(query);
    if (!config.aiEmbeddings) return lexical;
    const modelName = modelNameForTask(config, "embedding");
    const vectorMemories = this.index.all().filter((memory) =>
      memory.status === "active" && memory.embeddingModelName === modelName && Array.isArray(memory.embedding),
    );
    if (vectorMemories.length === 0) return lexical;

    try {
      const entityIds = [...query.entityIds, ...query.questIds, ...query.locationIds];
      const queryText = `${query.keywords.join(" ")}\nentities: ${entityIds.join(", ")}`;
      const { vectors } = await createEmbeddings({
        config,
        texts: [queryText],
        worldId: query.worldId,
        timelineId: query.timelineId,
        turnId,
        budget: runtime?.budget, signal: runtime?.signal,
      });
      const vector = vectors[0];
      if (!vector) return lexical;
      const lexicalById = new Map(lexical.hits.map((hit) => [hit.memory.id, hit]));
      const dot = (left: number[], right: number[]): number => left.reduce((sum, value, index) => sum + value * (right[index] ?? 0), 0);
      const magnitude = (values: number[]): number => Math.sqrt(dot(values, values));
      const queryMagnitude = magnitude(vector);
      if (queryMagnitude === 0) return lexical;

      const hits: RetrievalHit[] = vectorMemories.flatMap((memory) => {
        const embedding = memory.embedding!;
        if (embedding.length !== vector.length || (query.currentWorldTime !== undefined && memory.validUntil !== undefined && memory.validUntil <= query.currentWorldTime)) return [];
        const denominator = queryMagnitude * magnitude(embedding);
        if (denominator === 0) return [];
        const semanticRelevance = Math.max(0, Math.min(1, dot(vector, embedding) / denominator));
        const prior = lexicalById.get(memory.id);
        const score = (prior?.score ?? 0) * 0.6 + semanticRelevance * 0.4;
        return [{
          memory,
          score,
          breakdown: { ...(prior?.breakdown ?? { relevance: 0, importance: memory.importance, recency: 0, causalRelevance: 0, entityMatch: 0 }), semanticRelevance },
        }];
      });
      const vectorIds = new Set(hits.map((hit) => hit.memory.id));
      for (const hit of lexical.hits) if (!vectorIds.has(hit.memory.id)) hits.push(hit);
      hits.sort((left, right) => right.score - left.score);
      return {
        ...lexical,
        hits: hits.slice(0, query.topK),
        scannedCount: Math.max(lexical.scannedCount, vectorMemories.length),
        durationMs: Date.now() - startedAt,
        excluded: lexical.excluded.filter((item) => !vectorIds.has(item.memoryId)),
      };
    } catch (error) {
      if (error instanceof AiServiceError && (error.type === "agent_budget" || error.type === "aborted")) throw error;
      console.warn("[worldloom] 语义检索不可用，已回退关键词检索：", (error as Error).message);
      return lexical;
    }
  }

  /** Vectorize new memories in bounded batches; a failed request never blocks game state. */
  async embedMemories(config: AiConfig, memories: MemoryRecord[], turnId?: TurnId): Promise<number> {
    if (!config.aiEmbeddings) return 0;
    const modelName = modelNameForTask(config, "embedding");
    const pending = memories.filter((memory) => memory.embeddingModelName !== modelName);
    let embedded = 0;
    for (let offset = 0; offset < pending.length; offset += 32) {
      const batch = pending.slice(offset, offset + 32);
      const result = await createEmbeddings({
        config,
        texts: batch.map((memory) => memory.content.slice(0, 8000)),
        worldId: batch[0].worldId,
        timelineId: batch[0].timelineId,
        turnId,
      });
      const updates: MemoryRecord[] = [];
      for (let i = 0; i < batch.length; i += 1) {
        const latest = await memoriesRepository.get(batch[i].id);
        if (latest) updates.push({ ...latest, embedding: result.vectors[i], embeddingModelName: result.modelName });
      }
      if (updates.length > 0) {
        await memoriesRepository.putMany(updates);
        // Vector data is durable even if the player switched worlds while the request was in flight.
        // The singleton index must only receive records for its currently loaded world and timeline.
        if (this.isActiveScope(batch[0].worldId, batch[0].timelineId)) {
          for (const memory of updates) this.index.add(memory);
        }
        embedded += updates.length;
      }
    }
    return embedded;
  }

  /** 生成并持久化摘要（可恢复性校验后写入） */
  async createSummary(worldId: string, timelineId: string, events: GameEvent[], config?: AiConfig): Promise<{ ok: boolean; problems: string[] }> {
    const problems: string[] = [];
    const ordered = [...events].sort((a, b) => a.seq - b.seq);
    // Reuse existing IDs for the same range, including records created before
    // timeline-scoped IDs were introduced, so retries do not duplicate them.
    const existing = await summariesRepository.byTimeline(timelineId);
    const batches = config?.aiSummaries && ordered.length > MAX_EVENTS_PER_AI_SUMMARY
      ? Array.from({ length: Math.ceil(ordered.length / MAX_EVENTS_PER_AI_SUMMARY) }, (_, index) => ordered.slice(index * MAX_EVENTS_PER_AI_SUMMARY, (index + 1) * MAX_EVENTS_PER_AI_SUMMARY))
      : [ordered];
    const prepared: ReturnType<typeof summarizeEvents>[] = [];
    for (const batch of batches) {
      const summary = summarizeEvents({ worldId, timelineId, events: batch, createdAt: Date.now() });
      const previous = existing.find((record) => record.worldId === worldId && record.fromSeq === summary.fromSeq && record.toSeq === summary.toSeq);
      if (previous) summary.id = previous.id;
      if (config?.aiSummaries && batch.length > 0) {
        try {
          summary.content = await generateAiEventSummary({ config, worldId, timelineId, events: batch });
        } catch (error) {
          problems.push(`AI 摘要失败，已保存本地抽取式摘要：${(error as Error).message}`);
        }
      }
      const verification = verifySummary(summary, batch);
      if (!verification.ok) return verification;
      prepared.push(summary);
    }
    // 一个回合产生多段摘要时整体写入，避免中途失败后同回合被误判为已摘要。
    await summariesRepository.putMany(prepared);
    return { ok: true, problems };
  }

  allMemories(): MemoryRecord[] {
    return this.index.all();
  }
}

export const memoryService = new MemoryService();

/** 生成记忆输入的便捷函数（插件/测试用） */
export function buildMemoryInput(input: MemoryRecordInput): MemoryRecordInput {
  return { ...input, id: undefined } as MemoryRecordInput;
}

export { uuid };
