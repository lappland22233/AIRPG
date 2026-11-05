/**
 * 快照仓库：按时间线查询快照，支持取最近可用快照与裁剪。
 *
 * 阶段一 P1-3：读路径不再 `getAll` 全量物化。快照的 `state` 是整份权威状态，
 * 一条时间线跑久了会积累上百个快照；`latest()` 只要一条记录，却要把它们全部
 * 反序列化进内存。现在改用 `index.openCursor(range, "prev")` 只读所需条目。
 */

import type { Snapshot, TimelineId } from "@/types/save";
import { checksumOf, verifySnapshotChecksum } from "../checksum";
import { runInStore } from "../indexed-db";
import { BaseRepository } from "./base-repository";

/** 裁剪决策所需的快照元数据（刻意不含 `state` 大字段） */
export interface SnapshotMetadata {
  id: string;
  seq: number;
  turnCount: number;
  trigger: Snapshot["trigger"];
  createdAt: number;
}

const TIMELINE_INDEX = "timelineId_seq";

function timelineRange(timelineId: TimelineId, upperSeq: number = Infinity): IDBKeyRange {
  return IDBKeyRange.bound([timelineId, -Infinity], [timelineId, upperSeq]);
}

/** 快照摘要是否可信（算法不同时视为不可验证，与「已损坏」区分） */
async function verifySnapshot(snapshot: Snapshot): Promise<{ valid: boolean; unverifiable: boolean }> {
  return verifySnapshotChecksum(await checksumOf(snapshot.state), snapshot.checksum, snapshot.checksumAlg);
}

export class SnapshotsRepository extends BaseRepository<Snapshot> {
  constructor() {
    super("snapshots");
  }

  async byTimeline(timelineId: TimelineId): Promise<Snapshot[]> {
    return this.byIndex(TIMELINE_INDEX, timelineRange(timelineId));
  }

  /** 倒序游标只读第一条命中记录（不物化其余快照） */
  private firstBefore(timelineId: TimelineId, upperSeq: number): Promise<Snapshot | undefined> {
    return runInStore(this.storeName, "readonly", (store) =>
      new Promise<Snapshot | undefined>((resolve, reject) => {
        const request = store.index(TIMELINE_INDEX).openCursor(timelineRange(timelineId, upperSeq), "prev");
        request.onerror = () => reject(request.error ?? new Error("快照游标读取失败"));
        request.onsuccess = () => {
          const cursor = request.result;
          resolve(cursor ? (cursor.value as Snapshot) : undefined);
        };
      }),
    );
  }

  /** 最新快照（按 seq 倒序取第一） */
  async latest(timelineId: TimelineId): Promise<Snapshot | undefined> {
    return this.firstBefore(timelineId, Infinity);
  }

  /**
   * 不晚于 seq 的最近**完好**快照（回档/增量加载用）。
   *
   * 逐条向前校验 checksum：命中损坏快照时把上界压到它之前继续找，
   * 每轮只物化一条记录。摘要算法与当前环境不同的快照视为不可验证并跳过
   * （与 `GameRuntime.load` 的选取口径一致：不可验证的状态不能当作恢复起点）。
   */
  async latestAtOrBefore(timelineId: TimelineId, seq: number): Promise<Snapshot | undefined> {
    let upper = seq;
    for (;;) {
      const candidate = await this.firstBefore(timelineId, upper);
      if (!candidate) return undefined;
      const verdict = await verifySnapshot(candidate);
      if (verdict.valid) return candidate;
      // seq 为整数，压到 candidate.seq - 1 即严格前进，循环必然终止
      upper = candidate.seq - 1;
      if (upper < 0) return undefined;
    }
  }

  /**
   * 只读快照元数据（游标逐条提取，丢弃 `state`）：裁剪决策用。
   * 峰值内存 = 一条快照，而不是整条时间线的全部状态。
   */
  async listMetadata(timelineId: TimelineId): Promise<SnapshotMetadata[]> {
    return runInStore(this.storeName, "readonly", (store) =>
      new Promise<SnapshotMetadata[]>((resolve, reject) => {
        const metadata: SnapshotMetadata[] = [];
        const request = store.index(TIMELINE_INDEX).openCursor(timelineRange(timelineId), "next");
        request.onerror = () => reject(request.error ?? new Error("快照元数据读取失败"));
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) {
            resolve(metadata);
            return;
          }
          const value = cursor.value as Snapshot;
          metadata.push({
            id: value.id,
            seq: value.seq,
            turnCount: value.turnCount,
            trigger: value.trigger,
            createdAt: value.createdAt,
          });
          cursor.continue();
        };
      }),
    );
  }

  async deleteAfterSeq(timelineId: TimelineId, seq: number): Promise<number> {
    const stale = (await this.byTimeline(timelineId)).filter((s) => s.seq > seq);
    await this.deleteMany(stale.map((s) => s.id));
    return stale.length;
  }
}

export const snapshotsRepository = new SnapshotsRepository();
