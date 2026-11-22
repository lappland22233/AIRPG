/**
 * 叙事历史仓库：按时间线查询叙事条目（导出/回放/调试面板）。
 */

import type { NarrativeEntry, TimelineId } from "@/types/save";
import type { TurnId } from "@/types/common";
import { BaseRepository } from "./base-repository";
import { runInTransaction } from "../indexed-db";
import { deepClone } from "../clone";
import { assertTimelineWrite, hasTimelineSourceEvents, TIMELINE_WRITE_STORES, TimelineConflictError, type TimelineWriteFence } from "../timeline-write-fence";

export class NarrativeHistoryRepository extends BaseRepository<NarrativeEntry> {
  constructor() {
    super("narrativeHistory");
  }

  override async put(entry: NarrativeEntry, guard?: { fence: TimelineWriteFence; signal?: AbortSignal }): Promise<void> {
    if (!guard) return super.put(entry);
    await runInTransaction([...TIMELINE_WRITE_STORES, "narrativeHistory"], "readwrite", async (tx) => {
      await assertTimelineWrite(tx, entry.worldId, entry.timelineId, guard.fence);
      if (entry.eventIds.length && !await hasTimelineSourceEvents(tx, entry.timelineId, entry.eventIds)) {
        throw new TimelineConflictError();
      }
      guard.signal?.throwIfAborted();
      tx.objectStore("narrativeHistory").put(deepClone(entry));
    });
  }

  async byTimeline(timelineId: TimelineId): Promise<NarrativeEntry[]> {
    const entries = await this.byIndex(
      "timelineId_seq",
      IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]),
    );
    return entries.sort((a, b) => a.seq - b.seq);
  }

  async deleteAfterSeq(timelineId: TimelineId, seq: number): Promise<number> {
    const stale = (await this.byTimeline(timelineId)).filter((e) => e.seq > seq);
    await this.deleteMany(stale.map((e) => e.id));
    return stale.length;
  }

  /** 按 turnId 集合精确删除叙事条目（回档时用，避免 seq 复用导致残留） */
  async deleteByTurnIds(timelineId: TimelineId, turnIds: Set<TurnId>): Promise<number> {
    if (turnIds.size === 0) return 0;
    const entries = await this.byTimeline(timelineId);
    const stale = entries.filter((e) => turnIds.has(e.turnId));
    if (stale.length > 0) await this.deleteMany(stale.map((e) => e.id));
    return stale.length;
  }

  /** 删除指定 turnId 之后的所有叙事条目（含该 turnId 本身） */
  async deleteFromTurn(timelineId: TimelineId, fromTurnId: TurnId): Promise<number> {
    const entries = await this.byTimeline(timelineId);
    const fromIndex = entries.findIndex((e) => e.turnId === fromTurnId);
    if (fromIndex < 0) return 0;
    const stale = entries.slice(fromIndex);
    await this.deleteMany(stale.map((e) => e.id));
    return stale.length;
  }

  /** 分页查询（按 seq 降序，支持 offset/limit） */
  async page(timelineId: TimelineId, options: { offset?: number; limit?: number } = {}): Promise<NarrativeEntry[]> {
    const entries = await this.byTimeline(timelineId);
    const offset = options.offset ?? 0;
    const limit = options.limit ?? 50;
    return entries.slice(offset, offset + limit);
  }
}

export const narrativeHistoryRepository = new NarrativeHistoryRepository();
