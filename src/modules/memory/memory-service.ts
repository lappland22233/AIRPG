/**
 * 记忆服务：提交后抽取记忆、冲突版本化、检索入口、摘要生成。
 * 这是 L3 记忆与引擎/检索之间的编排层。
 */

import { uuid } from "@/db/uuid";
import type { GameEvent, MemoryRecord, MemoryRecordInput, RetrievalQuery, RetrievalResult, StateReader } from "@/types";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { MemoryIndex } from "./memory-index";
import { retrieve } from "./retrieval-engine";
import { extractMemoriesFromEvents, newMemoryId } from "./memory-extractors";
import { runPluginExtractors } from "./memory-extractor-registry";
import { summarizeEvents, verifySummary } from "./summarizer";
import type { RetrievalWeights } from "@/types";

export interface MemoryCommitResult {
  created: MemoryRecord[];
  superseded: Array<{ oldId: string; newId: string }>;
}

export class MemoryService {
  readonly index = new MemoryIndex();

  /** 从数据库加载索引 */
  async load(worldId: string, timelineId: string): Promise<void> {
    const all = await memoriesRepository.byTimeline(timelineId);
    this.index.loadAll(all);
    void worldId;
  }

  /**
   * 提交后抽取：从新事件生成记忆并持久化。
   * 冲突处理：同主体+同类别的 active 记忆 → 旧记忆 superseded（保留历史来源）。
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

    for (const input of inputs) {
      // 冲突检测：同主体 + 同类别 + 同 factKind 的 active 记忆视为旧事实
      const conflicting = this.index
        .bySubjectIds(input.subjectIds)
        .filter(
          (m) =>
            m.status === "active" &&
            m.category === input.category &&
            m.subjectIds.some((s) => input.subjectIds.includes(s)),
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
      this.index.add(record);
      created.push(record);

      for (const old of conflicting) {
        if (old.id === record.id) continue;
        this.index.supersede(old.id, record.id);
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

  /** 生成并持久化摘要（可恢复性校验后写入） */
  async createSummary(worldId: string, timelineId: string, events: GameEvent[]): Promise<{ ok: boolean; problems: string[] }> {
    const summary = summarizeEvents({ worldId, timelineId, events, createdAt: Date.now() });
    const verification = verifySummary(summary, events);
    if (!verification.ok) {
      // 摘要不完整：拒绝写入（S 级事实不得丢失）
      return verification;
    }
    await summariesRepository.put(summary);
    return { ok: true, problems: [] };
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
