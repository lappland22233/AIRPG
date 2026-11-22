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
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { MemoryIndex } from "./memory-index";
import { retrieve, DEFAULT_WEIGHTS, memoryVisibilityIssue } from "./retrieval-engine";
import { extractMemoriesFromEvents, newMemoryId } from "./memory-extractors";
import { runPluginExtractors } from "./memory-extractor-registry";
import { summarizeEvents, verifySummary } from "./summarizer";
import type { RetrievalWeights } from "@/types";
import { createEmbeddings } from "@/modules/ai/embedding-service";
import { modelNameForTask } from "@/modules/ai/ai-config-resolver";
import { generateAiEventSummary, MAX_EVENTS_PER_AI_SUMMARY } from "@/modules/ai/summary-service";
import { embedBatch } from "./memory-embedding-batch";
import { resolveMemoryPreset, type EffectiveMemoryPreset } from "./memory-settings";

export interface MemoryCommitResult {
  created: MemoryRecord[];
  superseded: Array<{ oldId: string; newId: string }>;
}

/** Only replace another version of the same fact, never unrelated history. */
function sameFact(old: MemoryRecord, input: MemoryRecordInput): boolean {
  if (old.category !== input.category || old.factKind !== (input.factKind ?? "certain")) return false;
  const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every((id, i) => id === b[i]);
  const sortedIds = (ids: string[]) => [...ids].sort();
  switch (input.category) {
    case "death":
    case "quest":
    case "item":
      return input.subjectIds.length > 0 && sameIds(old.subjectIds, input.subjectIds);
    case "promise": {
      const oldPromiseId = old.subjectIds[old.subjectIds.length - 1];
      const newPromiseId = input.subjectIds[input.subjectIds.length - 1];
      return Boolean(oldPromiseId && newPromiseId && oldPromiseId === newPromiseId);
    }
    case "faction":
    case "knowledge":
      return input.subjectIds.length > 0 && sameIds(old.subjectIds, input.subjectIds)
        && sameIds(old.relatedEntityIds, input.relatedEntityIds ?? []);
    case "relationship":
      return input.subjectIds.length > 0 && sameIds(old.subjectIds, input.subjectIds)
        && old.tags[1] === input.tags?.[1];
    case "story": {
      // story 版本化：按 (category, subjectIds排序, eventType标签, target标签) 判定同一事实
      const oldSorted = sortedIds(old.subjectIds);
      const newSorted = sortedIds(input.subjectIds);
      if (!sameIds(oldSorted, newSorted)) return false;
      const oldEventType = old.tags[0] ?? "";
      const newEventType = input.tags?.[0] ?? "";
      if (oldEventType === "" || oldEventType !== newEventType) return false;
      const oldTarget = old.tags?.find((t) => t.startsWith("target:")) ?? "";
      const newTarget = input.tags?.find((t) => t.startsWith("target:")) ?? "";
      if (oldTarget && newTarget) {
        return oldTarget === newTarget;
      }
      return false;
    }
    default:
      // Unknown plugin categories do not define a stable fact key.
      return false;
  }
}

export class MemoryService {
  readonly index = new MemoryIndex();
  private activeScope: { worldId: string; timelineId: string } | null = null;
  /** 缓存的世界检索权重（load 时从 world.memoryConfig.retentionWeights 读取） */
  private cachedRetentionWeights: RetrievalWeights | null = null;
  /** 缓存的有效记忆配置（供 #23 接线 agent-tools） */
  private cachedPreset: EffectiveMemoryPreset | null = null;

  private isActiveScope(worldId: string, timelineId: string): boolean {
    return this.activeScope?.worldId === worldId && this.activeScope.timelineId === timelineId;
  }

  /** 安全入索引：只有当前活动 scope 一致时才加入内存索引，否则只落库 */
  indexAddIfActive(memory: MemoryRecord): void {
    if (this.isActiveScope(memory.worldId, memory.timelineId)) {
      this.index.add(memory);
    }
  }

  indexUpdateEmbedding(memory: MemoryRecord): void {
    if (!this.isActiveScope(memory.worldId, memory.timelineId)) return;
    const indexed = this.index.get(memory.id);
    if (indexed?.content !== memory.content) return;
    this.index.add({ ...indexed, embedding: memory.embedding, embeddingModelName: memory.embeddingModelName });
  }

  /** 从数据库加载索引 */
  async load(worldId: string, timelineId: string): Promise<void> {
    agentQueryCache.clear();
    const scope = { worldId, timelineId };
    this.activeScope = scope;
    this.index.clear();
    this.cachedRetentionWeights = null;
    this.cachedPreset = null;
    const all = await memoriesRepository.byTimeline(timelineId);
    if (this.activeScope !== scope) return;
    this.index.loadAll(all.filter((memory) => memory.worldId === worldId && memory.timelineId === timelineId));
    // 加载世界配置中的 retentionWeights（死配置接线）
    try {
      const world = await worldsRepository.get(worldId);
      if (world && this.activeScope === scope) {
        if (world.ruleset?.memoryRetention?.retentionWeights) {
          this.cachedRetentionWeights = world.ruleset.memoryRetention.retentionWeights;
        }
        this.cachedPreset = resolveMemoryPreset(world.memoryConfig);
      }
    } catch { /* 世界不存在时不阻断索引加载 */ }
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
    verifySources = false,
  ): Promise<MemoryCommitResult> {
    const inputs = [
      ...extractMemoriesFromEvents(events),
      ...(readState ? runPluginExtractors(events, readState) : []),
    ];
    const created: MemoryRecord[] = [];
    const superseded: Array<{ oldId: string; newId: string }> = [];
    if (inputs.length === 0) return { created, superseded };

    const sourceIds = verifySources ? events.map((event) => event.id) : undefined;
    const scope = this.activeScope;
    const changed = new Map<string, MemoryRecord>();
    await memoriesRepository.writeExtraction(timelineId, sourceIds, (existing) => {
      const timelineMemories = existing.filter((memory) => memory.worldId === worldId);
      for (const input of inputs) {
        const conflicting = timelineMemories.filter((memory) => memory.status === "active" && sameFact(memory, input));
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
        changed.set(record.id, record);
        timelineMemories.push(record);
        created.push(record);

        for (const old of conflicting) {
          old.status = "superseded";
          old.supersededBy = record.id;
          old.validUntil = old.validUntil ?? record.validFrom;
          changed.set(old.id, old);
          superseded.push({ oldId: old.id, newId: record.id });
        }
      }
      return [...changed.values()];
    });
    if (this.activeScope === scope && this.isActiveScope(worldId, timelineId)) {
      for (const memory of changed.values()) this.index.add(memory);
    }
    return { created, superseded };
  }

  /** 检索（供上下文构建与记忆界面）；内部按 worldId 读取 retentionWeights */
  search(query: RetrievalQuery, weights?: RetrievalWeights): RetrievalResult {
    const effectiveWeights = weights ?? this.cachedRetentionWeights ?? DEFAULT_WEIGHTS;
    const result = retrieve(this.index, query, effectiveWeights);
    // 检索命中异步更新 lastAccessedAt（不阻断主流程）
    if (result.hits.length > 0) {
      this.updateLastAccessed(result.hits.map((h) => h.memory.id)).catch(() => {});
    }
    return result;
  }

  /** 异步更新记忆的 lastAccessedAt */
  private async updateLastAccessed(ids: string[]): Promise<void> {
    const now = Date.now();
    for (const id of ids) {
      const memory = this.index.get(id);
      if (memory) memory.lastAccessedAt = now;
    }
    await memoriesRepository.updateExisting(ids.map((id) => ({ id })), (latest) => ({
      ...latest,
      lastAccessedAt: Math.max(latest.lastAccessedAt ?? 0, now),
    }));
  }

  /**
   * 基础衰减：根据 importanceLevel + lastAccessedAt + validFrom 降权。
   * S 级永不降级；A 级只在超过 90 天未访问时降为 B；B/C 级超过 30 天未访问降低 importance。
   * 应由定期维护任务调用。
   */
  async applyDecay(currentWorldTime: number): Promise<number> {
    const now = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;
    const scope = this.activeScope;
    const candidates = this.index.all().filter((memory) => memory.status === "active" && memory.importanceLevel !== "S");
    const updated = await memoriesRepository.updateExisting(candidates, (latest, original) => {
      if (latest.timelineId !== original.timelineId || latest.worldId !== original.worldId || latest.status !== "active") return;
      const lastAccess = latest.lastAccessedAt ?? latest.createdAt;
      const daysSinceAccess = (now - lastAccess) / DAY_MS;
      const worldDays = (currentWorldTime - latest.validFrom) / (60 * 24);
      if (latest.importanceLevel === "A" && daysSinceAccess > 90 && worldDays > 90) {
        return { ...latest, importanceLevel: "B", importance: Math.max(0.3, latest.importance * 0.7) };
      }
      if ((latest.importanceLevel === "B" || latest.importanceLevel === "C") && daysSinceAccess > 30) {
        return { ...latest, importance: Math.max(0.1, latest.importance * 0.85) };
      }
    });
    if (this.activeScope === scope) {
      for (const memory of updated) this.indexAddIfActive(memory);
    }
    return updated.length;
  }

  /** 获取当前活动的有效记忆配置（供 #23 接线 agent-tools 读取 retrievalTopK/maxContextTokens） */
  getEffectivePreset(): EffectiveMemoryPreset | null {
    return this.cachedPreset;
  }

  /** 获取当前活动的检索权重 */
  getRetentionWeights(): RetrievalWeights | null {
    return this.cachedRetentionWeights;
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
      !memoryVisibilityIssue(memory, query) && memory.embeddingModelName === modelName && Array.isArray(memory.embedding),
    );
    const indexVersion = this.index.Version;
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
      // A rollback or scope change rebuilds the index while the provider is working.
      if (indexVersion !== this.index.Version) return this.search(query);
      const vector = vectors[0];
      if (!vector) return lexical;
      const lexicalById = new Map(lexical.hits.map((hit) => [hit.memory.id, hit]));
      const dot = (left: number[], right: number[]): number => left.reduce((sum, value, index) => sum + value * (right[index] ?? 0), 0);
      const magnitude = (values: number[]): number => Math.sqrt(dot(values, values));
      const queryMagnitude = magnitude(vector);
      if (queryMagnitude === 0) return lexical;

      const hits: RetrievalHit[] = vectorMemories.flatMap((memory) => {
        const embedding = memory.embedding!;
        if (embedding.length !== vector.length) return [];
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
      return indexVersion === this.index.Version ? lexical : this.search(query);
    }
  }

  /** Vectorize new memories in bounded batches; a failed request never blocks game state. */
  async embedMemories(config: AiConfig, memories: MemoryRecord[], turnId?: TurnId, signal?: AbortSignal): Promise<number> {
    if (!config.aiEmbeddings) return 0;
    const modelName = modelNameForTask(config, "embedding");
    const pending = memories.filter((memory) => memory.embeddingModelName !== modelName);
    let embedded = 0;
    for (let offset = 0; offset < pending.length; offset += 32) {
      if (signal?.aborted) break;
      const batch = pending.slice(offset, offset + 32);
      const result = await embedBatch({
        batch,
        config,
        turnId,
        signal,
        onPersisted: (memories) => {
          for (const memory of memories) this.indexUpdateEmbedding(memory);
        },
      });
      embedded += result.updates.length;
    }
    return embedded;
  }

  /** 生成并持久化摘要（可恢复性校验后写入）；校验失败时返回 problems 并回退本地抽取式摘要 */
  async createSummary(
    worldId: string,
    timelineId: string,
    events: GameEvent[],
    config?: AiConfig,
    verifySources = false,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; problems: string[] }> {
    const problems: string[] = [];
    const ordered = [...events].sort((a, b) => a.seq - b.seq);
    if (ordered.length === 0) return { ok: true, problems: [] };
    // Reuse existing IDs for the same range, including records created before
    // timeline-scoped IDs were introduced, so retries do not duplicate them.
    const existing = await summariesRepository.byTimeline(timelineId);
    const batches = config?.aiSummaries && ordered.length > MAX_EVENTS_PER_AI_SUMMARY
      ? Array.from({ length: Math.ceil(ordered.length / MAX_EVENTS_PER_AI_SUMMARY) }, (_, index) => ordered.slice(index * MAX_EVENTS_PER_AI_SUMMARY, (index + 1) * MAX_EVENTS_PER_AI_SUMMARY))
      : [ordered];
    const prepared: SummaryRecord[] = [];
    for (const batch of batches) {
      if (signal?.aborted) return { ok: false, problems };
      const summary = summarizeEvents({ worldId, timelineId, events: batch, createdAt: Date.now() });
      if (!summary) continue; // 空事件不落库
      const previous = existing.find((record) => record.worldId === worldId && record.fromSeq === summary.fromSeq && record.toSeq === summary.toSeq);
      if (previous) summary.id = previous.id;
      if (config?.aiSummaries && batch.length > 0) {
        try {
          summary.content = await generateAiEventSummary({ config, worldId, timelineId, events: batch, signal });
        } catch (error) {
          if (signal?.aborted) return { ok: false, problems };
          problems.push(`AI 摘要失败，已保存本地抽取式摘要：${(error as Error).message}`);
        }
      }
      const verification = verifySummary(summary, batch);
      if (!verification.ok) {
        // 校验失败：回退本地抽取式摘要（不用 AI 生成的 content）
        problems.push(...verification.problems);
        const fallback = summarizeEvents({ worldId, timelineId, events: batch, createdAt: Date.now() });
        if (fallback) {
          if (previous) fallback.id = previous.id;
          prepared.push(fallback);
        }
        continue;
      }
      prepared.push(summary);
    }
    if (signal?.aborted) return { ok: false, problems };
    if (prepared.length === 0) return { ok: true, problems };
    // 一个回合产生多段摘要时整体写入，避免中途失败后同回合被误判为已摘要。
    if (verifySources) {
      const saved = await summariesRepository.putManyWithSources(prepared, ordered.map((event) => event.id), signal);
      if (signal?.aborted) return { ok: false, problems };
      if (!saved) return { ok: false, problems: [...problems, "事件已回档或删除，未保存过期摘要"] };
    } else {
      await summariesRepository.putMany(prepared);
    }
    return { ok: true, problems };
  }

  /**
   * 获取区间摘要供上下文注入（供 #23 接线）。
   * 返回指定 seq 范围内的所有摘要，按 fromSeq 升序。
   */
  async getSummariesInRange(timelineId: string, fromSeq: number, toSeq: number): Promise<SummaryRecord[]> {
    const summaries = await summariesRepository.byTimeline(timelineId);
    return summaries
      .filter((s) => s.toSeq >= fromSeq && s.toSeq <= toSeq)
      .sort((a, b) => a.fromSeq - b.fromSeq);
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
