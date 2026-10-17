/**
 * 结构化记忆仓库。
 */

import type { MemoryRecord, TimelineId } from "@/types";
import { BaseRepository } from "./base-repository";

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
}

export const memoriesRepository = new MemoriesRepository();
