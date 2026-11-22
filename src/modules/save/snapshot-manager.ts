import { assertTimelineWrite, TIMELINE_WRITE_STORES, TimelineConflictError } from "@/db/timeline-write-fence";
/**
 * 快照管理器：按策略（每 25 回合 / 重大事件 / 手动）创建权威状态快照。
 * 快照用于加速加载（快照 + 增量事件回放）与回档恢复。
 *
 * 阶段一 P1-3 快照治理：
 * - 快照写入与状态头更新合并进**单事务**，且头字段在事务内读改写合并（防跨标签页覆盖）；
 * - 每次成功创建后裁剪历史快照（保留最近 10 个 + 每 100 回合里程碑 + 全部手动快照）；
 * - 策略钩子自带 try/catch：快照失败绝不让回合提交看起来失败，配额不足时告警并立即裁剪。
 */

import { uuid } from "@/db/uuid";
import { checksumOf, inferChecksumAlgorithm } from "@/db/checksum";
import { deepClone } from "@/db/clone";
import { isQuotaError, requestToPromise, runInTransaction } from "@/db/indexed-db";
import type { GameEvent } from "@/types/events";
import type { Snapshot, TimelineId } from "@/types/save";
import { snapshotsRepository, type SnapshotMetadata } from "@/db/repositories/snapshots-repository";
import { memoryService } from "@/modules/memory/memory-service";
import type { GameRuntime } from "@/modules/engine/turn-pipeline";
import { notifyStorageWarning } from "./storage-events";

export const SNAPSHOT_INTERVAL_TURNS = 25;

/** 裁剪时保留的最近快照数 */
export const SNAPSHOT_KEEP_RECENT = 10;

/** 裁剪时每多少回合保留一个里程碑快照（0 = 不保留里程碑） */
export const SNAPSHOT_MILESTONE_TURNS = 100;

/** 触发快照的重大事件类型 → 快照触发原因 */
const MAJOR_EVENT_TRIGGERS: Array<{ types: string[]; trigger: Snapshot["trigger"] }> = [
  { types: ["CHARACTER_DIED"], trigger: "character_death" },
  { types: ["RULESET_CHANGED"], trigger: "ruleset_change" },
  { types: ["QUEST_COMPLETED", "QUEST_FAILED"], trigger: "quest_major" },
  { types: ["FACTION_REPUTATION_CHANGED"], trigger: "faction_change" },
];

/**
 * 依据一批已提交事件与当前回合数判定是否应触发快照。
 * 优先级：不可逆重大事件 > 任务/阵营 > 周期性。
 */
export function classifySnapshotTrigger(
  events: GameEvent[],
  turnCount: number,
  interval = SNAPSHOT_INTERVAL_TURNS,
): Snapshot["trigger"] | null {
  const types = new Set(events.map((e) => e.type));
  for (const rule of MAJOR_EVENT_TRIGGERS) {
    if (rule.types.some((t) => types.has(t))) return rule.trigger;
  }
  if (interval > 0 && turnCount > 0 && turnCount % interval === 0) return "periodic";
  return null;
}

/** 创建并持久化快照（同一 seq 已存在快照则跳过） */
export async function createSnapshot(runtime: GameRuntime, trigger: Snapshot["trigger"]): Promise<Snapshot | null> {
  const state = runtime.getState();
  const seq = state.lastEventSeq;
  if (seq <= 0) return null;

  const fence = runtime.committedFence;
  if (fence.seq !== seq || !fence.eventId) throw new TimelineConflictError();
  const serialized = runtime.serialize();
  // 摘要必须在事务外算：`crypto.subtle.digest` 是普通 Promise，
  // 事务内 await 它会让 IndexedDB 提前提交（写入不再属于该事务）。
  const checksum = await checksumOf(serialized);
  const snapshot: Snapshot = {
    id: `snap_${uuid()}`,
    worldId: runtime.worldId,
    timelineId: runtime.timelineId,
    seq,
    sourceEventId: fence.eventId,
    turnCount: state.turnCount,
    rulesetVersion: state.rulesetVersion,
    memoryIndexVersion: memoryService.index.Version,
    state: serialized,
    checksum,
    checksumAlg: inferChecksumAlgorithm(checksum),
    createdAt: Date.now(),
    trigger,
  };

  const saved = await runInTransaction([...TIMELINE_WRITE_STORES, "snapshots"], "readwrite", async tx => {
    const head = await assertTimelineWrite(tx, snapshot.worldId, snapshot.timelineId, fence);
    if (!head || head.lastEventSeq !== seq) throw new TimelineConflictError();
    const store = tx.objectStore("snapshots");
    if (trigger !== "manual") {
      const existing = await requestToPromise(store.index("timelineId_seq").getAll(
        IDBKeyRange.only([snapshot.timelineId, seq]),
      ) as IDBRequest<Snapshot[]>);
      const sameEvent = existing.find(candidate => candidate.sourceEventId === snapshot.sourceEventId && candidate.checksum === checksum);
      if (sameEvent) return sameEvent;
    }
    store.put(deepClone(snapshot));
    tx.objectStore("gameStates").put({ ...head, lastSnapshotId: snapshot.id, updatedAt: Date.now() });
    return snapshot;
  });

  // 裁剪放在事务外：它自己是一次读 + 一次批量删，且失败不应回滚刚写入的快照。
  try {
    await pruneSnapshots(runtime.timelineId);
  } catch (error) {
    console.warn("[worldloom] 快照裁剪失败（已保留新快照）：", error);
  }
  return saved;
}

/** 快照裁剪参数 */
export interface PruneSnapshotsOptions {
  /** 保留最近多少个快照（默认 10） */
  keepRecent?: number;
  /** 每多少回合保留一个里程碑（默认 100；0 = 不保留里程碑） */
  milestoneEvery?: number;
}

/**
 * 选出应被裁剪的快照 ID（纯函数，便于单测）。
 *
 * 保留规则（并集）：
 * 1. 最近 `keepRecent` 个（按 seq 倒序）——增量加载与回档的常用区间；
 * 2. 每 `milestoneEvery` 回合的第一个快照——长线存档仍能跳回早期节点；
 * 3. 全部 `manual` 触发快照——玩家显式留下的存档点，任何自动策略都不得删。
 */
export function selectPrunedSnapshotIds(
  snapshots: ReadonlyArray<SnapshotMetadata>,
  options: PruneSnapshotsOptions = {},
): string[] {
  const keepRecent = Math.max(0, options.keepRecent ?? SNAPSHOT_KEEP_RECENT);
  const milestoneEvery = Math.max(0, options.milestoneEvery ?? SNAPSHOT_MILESTONE_TURNS);
  if (snapshots.length === 0) return [];

  const keep = new Set<string>();
  const bySeqDesc = [...snapshots].sort((a, b) => b.seq - a.seq || b.createdAt - a.createdAt);
  for (const snapshot of bySeqDesc.slice(0, keepRecent)) keep.add(snapshot.id);
  for (const snapshot of snapshots) {
    if (snapshot.trigger === "manual") keep.add(snapshot.id);
  }
  if (milestoneEvery > 0) {
    const bySeqAsc = [...snapshots].sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt);
    let boundary = milestoneEvery;
    for (const snapshot of bySeqAsc) {
      if (snapshot.turnCount < boundary) continue;
      keep.add(snapshot.id);
      boundary = (Math.floor(snapshot.turnCount / milestoneEvery) + 1) * milestoneEvery;
    }
  }
  return snapshots.filter((snapshot) => !keep.has(snapshot.id)).map((snapshot) => snapshot.id);
}

/**
 * 裁剪一条时间线的历史快照，返回删除数量。
 * 决策只读元数据（游标逐条，不物化 `state`），删除在单事务内完成。
 */
export async function pruneSnapshots(
  timelineId: TimelineId,
  options: PruneSnapshotsOptions = {},
): Promise<number> {
  const metadata = await snapshotsRepository.listMetadata(timelineId);
  const staleIds = selectPrunedSnapshotIds(metadata, options);
  if (staleIds.length === 0) return 0;
  await snapshotsRepository.deleteMany(staleIds);
  return staleIds.length;
}

export interface SnapshotPolicyOptions {
  interval?: number;
}

/**
 * 将快照策略挂载到运行时：每次提交后按判定自动创建快照。
 * 返回卸载函数。
 *
 * 钩子必须自己吞掉异常：它挂在回合提交之后，抛出会让一次**已成功落库**的回合
 * 在界面上表现为失败（玩家重试 → 重复提交）。配额不足属于可自愈场景，
 * 除了告警还要立即裁剪腾出空间。
 */
export function attachSnapshotPolicy(runtime: GameRuntime, options: SnapshotPolicyOptions = {}): () => void {
  const interval = options.interval ?? SNAPSHOT_INTERVAL_TURNS;
  const hook = async (events: GameEvent[]): Promise<void> => {
    try {
      const trigger = classifySnapshotTrigger(events, runtime.getState().turnCount, interval);
      if (trigger) await createSnapshot(runtime, trigger);
    } catch (error) {
      if (isQuotaError(error)) {
        const message = "本地存储配额不足，本次自动快照未写入；正在裁剪历史快照以释放空间。";
        console.warn(`[worldloom] ${message}`, error);
        notifyStorageWarning(message, { source: "snapshot-policy", quota: true });
        try {
          const removed = await pruneSnapshots(runtime.timelineId, { keepRecent: 3, milestoneEvery: 0 });
          if (removed > 0) {
            notifyStorageWarning(`已裁剪 ${removed} 个历史快照（手动快照全部保留）。`, {
              source: "snapshot-policy",
              quota: true,
            });
          }
        } catch (pruneError) {
          console.warn("[worldloom] 配额告警后的快照裁剪失败：", pruneError);
        }
        return;
      }
      console.warn(`[worldloom] 自动快照失败（回合已正常提交）：${(error as Error).message}`, error);
      notifyStorageWarning(`自动快照失败：${(error as Error).message}`, { source: "snapshot-policy" });
    }
  };
  runtime.onAfterCommit(hook);
  return () => {
    // GameRuntime 未提供移除钩子；策略钩子幂等（同 seq 跳过），此处仅作语义占位。
  };
}

export function listSnapshots(timelineId: string): Promise<Snapshot[]> {
  return snapshotsRepository.byTimeline(timelineId);
}
