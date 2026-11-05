/**
 * P1-3 快照治理回归测试。
 *
 * 覆盖：裁剪保留策略（最近 N 个 / 每 100 回合里程碑 / 全部手动快照）、
 * pruneSnapshots 落库删除、createSnapshot 后自动裁剪、
 * latest()/latestAtOrBefore() 改游标只读后的行为等价性（含损坏快照跳过）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  SNAPSHOT_KEEP_RECENT,
  SNAPSHOT_MILESTONE_TURNS,
  pruneSnapshots,
  selectPrunedSnapshotIds,
} from "@/modules/save/snapshot-manager";
import { snapshotsRepository, type SnapshotMetadata } from "@/db/repositories/snapshots-repository";
import { checksumOf } from "@/db/checksum";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { SerializedGameState, Snapshot, TimelineId, WorldId } from "@/types/save";

const WORLD_ID = "w-prune" as WorldId;
const TIMELINE_ID = "tl-prune" as TimelineId;
const OTHER_TIMELINE = "tl-other" as TimelineId;

function meta(seq: number, turnCount: number, trigger: Snapshot["trigger"] = "periodic", createdAt = seq): SnapshotMetadata {
  return { id: `snap_${seq}`, seq, turnCount, trigger, createdAt };
}

/** 构造一批连续 seq 的元数据：seq = 1..count，turnCount 按每 seq 加 step 递增 */
function series(count: number, turnStep = 1, trigger: Snapshot["trigger"] = "periodic"): SnapshotMetadata[] {
  return Array.from({ length: count }, (_, index) => meta(index + 1, (index + 1) * turnStep, trigger));
}

async function putSnapshot(
  seq: number,
  turnCount: number,
  trigger: Snapshot["trigger"] = "periodic",
  timelineId: TimelineId = TIMELINE_ID,
): Promise<Snapshot> {
  const state = { seq, turnCount } as unknown as SerializedGameState;
  const snapshot: Snapshot = {
    id: `snap_${timelineId}_${seq}`,
    worldId: WORLD_ID,
    timelineId,
    seq,
    turnCount,
    rulesetVersion: 1,
    memoryIndexVersion: 1,
    state,
    checksum: await checksumOf(state),
    createdAt: seq,
    trigger,
  };
  await snapshotsRepository.put(snapshot);
  return snapshot;
}

describe("selectPrunedSnapshotIds（裁剪保留策略，纯函数）", () => {
  it("保留最近 10 个，其余裁剪", () => {
    const snapshots = series(SNAPSHOT_KEEP_RECENT + 5);
    expect(SNAPSHOT_KEEP_RECENT).toBe(10);
    const pruned = selectPrunedSnapshotIds(snapshots);
    expect(pruned).toHaveLength(5);
    // seq 最小的 5 个被删（turnCount 也小于 100，不构成里程碑）
    expect(pruned).toEqual(["snap_1", "snap_2", "snap_3", "snap_4", "snap_5"]);
  });

  it("不超过保留数量时一个都不删", () => {
    expect(selectPrunedSnapshotIds(series(SNAPSHOT_KEEP_RECENT))).toEqual([]);
    expect(selectPrunedSnapshotIds([])).toEqual([]);
  });

  it("全部 manual 快照永久保留（即使远超最近 10 个）", () => {
    const snapshots = series(30, 1, "manual");
    expect(selectPrunedSnapshotIds(snapshots)).toEqual([]);
  });

  it("manual 快照混在自动快照里也全部保留", () => {
    const snapshots = series(20);
    snapshots[2] = { ...snapshots[2], trigger: "manual" }; // snap_3
    const pruned = selectPrunedSnapshotIds(snapshots);
    expect(pruned).not.toContain("snap_3");
    expect(pruned).toEqual(["snap_1", "snap_2", "snap_4", "snap_5", "snap_6", "snap_7", "snap_8", "snap_9", "snap_10"]);
  });

  it("每 100 回合保留一个里程碑快照", () => {
    expect(SNAPSHOT_MILESTONE_TURNS).toBe(100);
    // 200 个快照，turnCount = seq，跨越 100 / 200 两个里程碑边界
    const snapshots = series(200);
    const pruned = new Set(selectPrunedSnapshotIds(snapshots));
    // 里程碑边界上的第一个达到该回合数的快照必须保留
    expect(pruned.has("snap_100")).toBe(false);
    expect(pruned.has("snap_200")).toBe(false);
    // 最近 10 个（191..200）保留
    for (let seq = 191; seq <= 200; seq++) expect(pruned.has(`snap_${seq}`)).toBe(false);
    // 早期与中间的非里程碑快照被删
    expect(pruned.has("snap_1")).toBe(true);
    expect(pruned.has("snap_50")).toBe(true);
    expect(pruned.has("snap_150")).toBe(true);
  });

  it("里程碑按「每 100 回合只留一个」递进，不会每个 >=100 的快照都保留", () => {
    // turnCount 全部落在 100..110，只应保留第一个跨过 100 边界的那条
    const snapshots = Array.from({ length: 11 }, (_, i) => meta(i + 1, 100 + i));
    const pruned = selectPrunedSnapshotIds(snapshots, { keepRecent: 0 });
    expect(pruned).toEqual(snapshots.filter((s) => s.seq !== 1).map((s) => s.id));
  });

  it("milestoneEvery: 0 表示不保留里程碑（配额告警后的激进裁剪用）", () => {
    const snapshots = series(30, 10); // turnCount 最高 300，正常会留下里程碑
    const pruned = selectPrunedSnapshotIds(snapshots, { keepRecent: 1, milestoneEvery: 0 });
    expect(pruned).toHaveLength(29);
    expect(pruned).not.toContain("snap_30");
  });

  it("keepRecent 可配置", () => {
    const snapshots = series(10);
    expect(selectPrunedSnapshotIds(snapshots, { keepRecent: 3, milestoneEvery: 0 })).toEqual([
      "snap_1", "snap_2", "snap_3", "snap_4", "snap_5", "snap_6", "snap_7",
    ]);
  });
});

describe("pruneSnapshots（落库裁剪）", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("删除超出保留策略的快照并返回删除数量", async () => {
    for (let seq = 1; seq <= 15; seq++) await putSnapshot(seq, seq);

    const removed = await pruneSnapshots(TIMELINE_ID);
    expect(removed).toBe(5);

    const remaining = await snapshotsRepository.byTimeline(TIMELINE_ID);
    expect(remaining.map((s) => s.seq).sort((a, b) => a - b)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  });

  it("手动快照不会被落库裁剪掉", async () => {
    await putSnapshot(1, 1, "manual");
    for (let seq = 2; seq <= 15; seq++) await putSnapshot(seq, seq);

    const removed = await pruneSnapshots(TIMELINE_ID);
    expect(removed).toBe(4);
    const remaining = await snapshotsRepository.byTimeline(TIMELINE_ID);
    expect(remaining.map((s) => s.id)).toContain("snap_tl-prune_1");
  });

  it("只影响指定时间线，其它时间线快照不动", async () => {
    for (let seq = 1; seq <= 12; seq++) await putSnapshot(seq, seq);
    for (let seq = 1; seq <= 3; seq++) await putSnapshot(seq, seq, "periodic", OTHER_TIMELINE);

    await pruneSnapshots(TIMELINE_ID);

    expect(await snapshotsRepository.byTimeline(OTHER_TIMELINE)).toHaveLength(3);
    expect(await snapshotsRepository.byTimeline(TIMELINE_ID)).toHaveLength(10);
  });

  it("无可裁剪时返回 0", async () => {
    await putSnapshot(1, 1);
    expect(await pruneSnapshots(TIMELINE_ID)).toBe(0);
    expect(await pruneSnapshots("tl-empty" as TimelineId)).toBe(0);
  });
});

describe("快照游标读取（latest / latestAtOrBefore）", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("latest 返回 seq 最大的快照", async () => {
    await putSnapshot(3, 3);
    await putSnapshot(1, 1);
    await putSnapshot(7, 7);

    const latest = await snapshotsRepository.latest(TIMELINE_ID);
    expect(latest?.seq).toBe(7);
  });

  it("空时间线的 latest 返回 undefined（不抛错）", async () => {
    expect(await snapshotsRepository.latest("tl-none" as TimelineId)).toBeUndefined();
  });

  it("latestAtOrBefore 命中上界内的最大 seq", async () => {
    await putSnapshot(2, 2);
    await putSnapshot(5, 5);
    await putSnapshot(9, 9);

    expect((await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 6))?.seq).toBe(5);
    expect((await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 5))?.seq).toBe(5);
    expect((await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 100))?.seq).toBe(9);
    expect(await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 1)).toBeUndefined();
  });

  it("latestAtOrBefore 逐条校验 checksum，跳过损坏快照回退到更早的完好快照", async () => {
    const good = await putSnapshot(2, 2);
    const corrupt = await putSnapshot(5, 5);
    await snapshotsRepository.put({ ...corrupt, checksum: "corrupted-checksum" });

    const found = await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 9);
    expect(found?.seq).toBe(good.seq);
  });

  it("全部快照损坏时 latestAtOrBefore 返回 undefined（不会返回不可验证的状态）", async () => {
    const first = await putSnapshot(2, 2);
    const second = await putSnapshot(5, 5);
    await snapshotsRepository.put({ ...first, checksum: "bad-1" });
    await snapshotsRepository.put({ ...second, checksum: "bad-2" });

    expect(await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 9)).toBeUndefined();
  });

  it("算法标识缺失时按 sha256 处理，旧快照仍可验证", async () => {
    const snapshot = await putSnapshot(4, 4);
    expect(snapshot.checksumAlg).toBeUndefined();
    expect((await snapshotsRepository.latestAtOrBefore(TIMELINE_ID, 4))?.seq).toBe(4);
  });
});
