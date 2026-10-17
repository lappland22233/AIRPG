/**
 * 叙事历史仓库：按时间线查询叙事条目（导出/回放/调试面板）。
 */

import type { NarrativeEntry, TimelineId } from "@/types/save";
import { BaseRepository } from "./base-repository";

export class NarrativeHistoryRepository extends BaseRepository<NarrativeEntry> {
  constructor() {
    super("narrativeHistory");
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
}

export const narrativeHistoryRepository = new NarrativeHistoryRepository();
