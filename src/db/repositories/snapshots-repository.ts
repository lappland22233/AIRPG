/**
 * 快照仓库：按时间线查询快照，支持取最近可用快照。
 */

import type { Snapshot, TimelineId } from "@/types/save";
import { BaseRepository } from "./base-repository";

export class SnapshotsRepository extends BaseRepository<Snapshot> {
  constructor() {
    super("snapshots");
  }

  async byTimeline(timelineId: TimelineId): Promise<Snapshot[]> {
    return this.byIndex("timelineId_seq", IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]));
  }

  /** 最新快照（按 seq 倒序取第一） */
  async latest(timelineId: TimelineId): Promise<Snapshot | undefined> {
    const all = await this.byTimeline(timelineId);
    return all.sort((a, b) => b.seq - a.seq)[0];
  }

  /** 不晚于 seq 的最近快照（回档/增量加载用） */
  async latestAtOrBefore(timelineId: TimelineId, seq: number): Promise<Snapshot | undefined> {
    const all = await this.byTimeline(timelineId);
    return all.filter((s) => s.seq <= seq).sort((a, b) => b.seq - a.seq)[0];
  }

  async deleteAfterSeq(timelineId: TimelineId, seq: number): Promise<number> {
    const stale = (await this.byTimeline(timelineId)).filter((s) => s.seq > seq);
    await this.deleteMany(stale.map((s) => s.id));
    return stale.length;
  }
}

export const snapshotsRepository = new SnapshotsRepository();
