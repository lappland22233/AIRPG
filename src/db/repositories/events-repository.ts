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

  /**
   * 阶段五长局优化：利用 timelineId_seq 复合索引反向游标直读最大 seq，
   * 消除原先为了获取最大 seq 而全量加载/深拷贝全部历史事件的 O(N) 灾难。
   */
  async maxSeq(timelineId: TimelineId): Promise<number> {
    const range = IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]);
    const key = await this.firstKeyByIndex("timelineId_seq", range, "prev");
    if (Array.isArray(key) && typeof key[1] === "number") {
      return key[1];
    }
    return 0;
  }

  /**
   * 阶段五长局优化：利用 timelineId_seq 复合索引的原生 count(range) 查询事件总数，
   * 消除全量读取与反序列化开销。
   */
  async countByTimeline(timelineId: TimelineId): Promise<number> {
    const range = IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]);
    return this.countByIndex("timelineId_seq", range);
  }
}

export const eventsRepository = new EventsRepository();
