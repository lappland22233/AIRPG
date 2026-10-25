/**
 * 结构化记忆仓库。
 */

import type { MemoryRecord, TimelineId } from "@/types";
import { BaseRepository } from "./base-repository";
import { runInTransaction } from "../indexed-db";
import { deepClone } from "../clone";

export class MemoriesRepository extends BaseRepository<MemoryRecord> {
  constructor() {
    super("memories");
  }

  async byTimeline(timelineId: TimelineId): Promise<MemoryRecord[]> {
    return this.byIndex("timelineId_status", IDBKeyRange.bound([timelineId, ""], [timelineId, "\uffff"]));
  }

  async activeByTimeline(timelineId: TimelineId): Promise<MemoryRecord[]> {
    const all = await this.byTimeline(timelineId);
    return all.filter((m) => m.status === "active");
  }

  async bySubject(timelineId: TimelineId, subjectId: string): Promise<MemoryRecord[]> {
    const all = await this.byTimeline(timelineId);
    return all.filter((m) => m.subjectIds.includes(subjectId) || m.relatedEntityIds.includes(subjectId));
  }

  /**
   * Merge AI-owned retrieval metadata into the latest rows inside one read/write
   * transaction. Event commits may supersede a memory while an AI request is in
   * flight, so its stale snapshot must never replace newer lifecycle metadata.
   */
  async mergeAiMetadata(
    updates: MemoryRecord[],
    originals: Map<string, MemoryRecord>,
  ): Promise<MemoryRecord[]> {
    if (updates.length === 0) return [];
    const applied: MemoryRecord[] = [];
    await runInTransaction(["memories"], "readwrite", (tx) => {
      const store = tx.objectStore("memories");
      for (const update of updates) {
        const request = store.get(update.id) as IDBRequest<MemoryRecord | undefined>;
        request.onsuccess = () => {
          const latest = request.result;
          if (!latest) return;
          const original = originals.get(update.id);
          const lifecycleChanged = !original || latest.status !== original.status ||
            latest.supersededBy !== original.supersededBy || latest.validUntil !== original.validUntil;
          const originalSources = new Set(original?.sourceEventIds ?? []);
          const concurrentSources = latest.sourceEventIds.filter((id) => !originalSources.has(id));
          const sourceEventIds = [...new Set([...update.sourceEventIds, ...concurrentSources])];
          const unresolved = sourceEventIds.length === 0;
          const merged: MemoryRecord = {
            ...latest,
            // These are the only ordinary fields the memory organizer owns.
            importance: latest.importanceLevel === "S" ? Math.max(latest.importance, update.importance) : update.importance,
            importanceLevel: latest.importanceLevel === "S" ? "S" : update.importanceLevel,
            tags: [...update.tags],
            sourceEventIds,
            ...(unresolved ? { factKind: "speculation", confidence: Math.min(latest.confidence, update.confidence, 0.4) } : {}),
          };

          // Keep a lifecycle update committed while the AI was thinking. Only
          // apply restoration/dispute decisions when the lifecycle still matches
          // the snapshot used to prepare this proposal.
          if (!lifecycleChanged) {
            merged.status = unresolved ? "disputed" : update.status;
            if (update.status === "active" && latest.status === "superseded") {
              merged.supersededBy = undefined;
              merged.validUntil = undefined;
            }
          }
          store.put(deepClone(merged));
          applied.push(merged);
        };
      }
    });
    return applied;
  }
}

export const memoriesRepository = new MemoriesRepository();
