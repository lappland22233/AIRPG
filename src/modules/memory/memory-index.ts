/**
 * 记忆索引：内存倒排索引 + 结构化索引（主体/类别/标签），支撑按需检索。
 * 索引版本号在任何变更时递增（上下文缓存失效依据之一）。
 */

import type { MemoryRecord, RetrievalQuery } from "@/types";
import { InvertedIndex } from "./inverted-index";

export class MemoryIndex {
  private readonly byId = new Map<string, MemoryRecord>();
  private readonly inverted = new InvertedIndex();
  private readonly bySubjectIndex = new Map<string, Set<string>>();
  private readonly byCategoryIndex = new Map<string, Set<string>>();
  private version = 0;

  get Version(): number {
    return this.version;
  }

  get size(): number {
    return this.byId.size;
  }

  /** 全量加载（阶段 6 起支持增量；当前记忆量级可接受） */
  loadAll(memories: MemoryRecord[]): void {
    this.clear();
    for (const memory of memories) this.add(memory);
  }

  add(memory: MemoryRecord): void {
    this.byId.set(memory.id, memory);
    this.inverted.add(memory.id, `${memory.content} ${memory.tags.join(" ")} ${memory.category}`);
    for (const subject of memory.subjectIds) {
      let set = this.bySubjectIndex.get(subject);
      if (!set) {
        set = new Set();
        this.bySubjectIndex.set(subject, set);
      }
      set.add(memory.id);
    }
    let catSet = this.byCategoryIndex.get(memory.category);
    if (!catSet) {
      catSet = new Set();
      this.byCategoryIndex.set(memory.category, catSet);
    }
    catSet.add(memory.id);
    this.version += 1;
  }

  /** 版本化取代：旧记忆标记 superseded（不删除） */
  supersede(oldId: string, newId: string, worldTime?: number): void {
    const old = this.byId.get(oldId);
    if (!old) return;
    old.status = "superseded";
    old.supersededBy = newId;
    old.validUntil = old.validUntil ?? worldTime;
    this.version += 1;
  }

  get(id: string): MemoryRecord | undefined {
    return this.byId.get(id);
  }

  all(): MemoryRecord[] {
    return [...this.byId.values()];
  }

  bySubjectIds(ids: string[]): MemoryRecord[] {
    const out = new Map<string, MemoryRecord>();
    for (const id of ids) {
      for (const memId of this.bySubjectIndex.get(id) ?? []) {
        const memory = this.byId.get(memId);
        if (memory) out.set(memId, memory);
      }
    }
    return [...out.values()];
  }

  byCategory(category: string): MemoryRecord[] {
    return [...(this.byCategoryIndex.get(category) ?? [])].map((id) => this.byId.get(id)!).filter(Boolean);
  }

  /** 关键词检索（倒排索引） */
  keywordSearch(keywords: string[]): Map<string, number> {
    return this.inverted.query(keywords.join(" "));
  }

  /** 检索候选集：实体匹配 ∪ 关键词匹配 */
  candidates(query: RetrievalQuery): MemoryRecord[] {
    const out = new Map<string, MemoryRecord>();
    const entityIds = [...query.entityIds, ...query.questIds, ...query.locationIds];
    for (const memory of this.bySubjectIds(entityIds)) out.set(memory.id, memory);
    for (const [memId] of this.keywordSearch(query.keywords)) {
      const memory = this.byId.get(memId);
      if (memory) out.set(memId, memory);
    }
    // S 级记忆永远在候选集中（不得因摘要丢失）
    for (const memory of this.byId.values()) {
      if (memory.importanceLevel === "S" && memory.status === "active") out.set(memory.id, memory);
    }
    return [...out.values()];
  }

  clear(): void {
    this.byId.clear();
    this.inverted.clear();
    this.bySubjectIndex.clear();
    this.byCategoryIndex.clear();
    this.version += 1;
  }
}
