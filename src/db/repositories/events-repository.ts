/**
 * 事件日志仓库：时间线查询、seq 分配、来源行动查询。
 */

import type { GameEvent, TimelineId } from "@/types";
import { BaseRepository } from "./base-repository";

export class EventsRepository extends BaseRepository<GameEvent> {
  constructor() {
    super("events");
  }

  async byTimeline(timelineId: TimelineId): Promise<GameEvent[]> {
    return this.byIndex("timelineId_seq", IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]));
  }

  async byType(timelineId: TimelineId, type: string): Promise<GameEvent[]> {
    return this.byIndex("timelineId_type", IDBKeyRange.only([timelineId, type]));
  }

  async maxSeq(timelineId: TimelineId): Promise<number> {
    const events = await this.byTimeline(timelineId);
    return events.reduce((max, e) => Math.max(max, e.seq), 0);
  }

  async countByTimeline(timelineId: TimelineId): Promise<number> {
    return (await this.byTimeline(timelineId)).length;
  }
}

export const eventsRepository = new EventsRepository();
