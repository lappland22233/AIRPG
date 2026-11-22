/**
 * 摘要仓库。
 */

import type { SummaryRecord, TimelineId } from "@/types";
import { BaseRepository } from "./base-repository";
import { runInTransaction } from "../indexed-db";
import { hasTimelineSourceEvents } from "../timeline-write-fence";
import { deepClone } from "../clone";

export class SummariesRepository extends BaseRepository<SummaryRecord> {
  constructor() {
    super("summaries");
  }

  async byTimeline(timelineId: TimelineId): Promise<SummaryRecord[]> {
    return this.byIndex("timelineId_fromSeq", IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]));
  }

  async putManyWithSources(summaries: SummaryRecord[], sourceIds: readonly string[], signal?: AbortSignal): Promise<boolean> {
    if (summaries.length === 0) return true;
    return runInTransaction(["summaries", "events"], "readwrite", async (tx) => {
      if (!await hasTimelineSourceEvents(tx, summaries[0].timelineId, sourceIds) || signal?.aborted) return false;
      const store = tx.objectStore("summaries");
      for (const summary of summaries) store.put(deepClone(summary));
      return true;
    });
  }
}

export const summariesRepository = new SummariesRepository();
