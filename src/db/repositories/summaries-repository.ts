/**
 * 摘要仓库。
 */

import type { SummaryRecord, TimelineId } from "@/types";
import { BaseRepository } from "./base-repository";

export class SummariesRepository extends BaseRepository<SummaryRecord> {
  constructor() {
    super("summaries");
  }

  async byTimeline(timelineId: TimelineId): Promise<SummaryRecord[]> {
    return this.byIndex("timelineId_fromSeq", IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]));
  }
}

export const summariesRepository = new SummariesRepository();
