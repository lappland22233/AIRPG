/**
 * 快照管理器：按策略（每 25 回合 / 重大事件 / 手动）创建权威状态快照。
 * 快照用于加速加载（快照 + 增量事件回放）与回档恢复。
 */

import { uuid } from "@/db/uuid";
import { checksumOf } from "@/db/checksum";
import type { GameEvent } from "@/types/events";
import type { Snapshot } from "@/types/save";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { memoryService } from "@/modules/memory/memory-service";
import type { GameRuntime } from "@/modules/engine/turn-pipeline";

export const SNAPSHOT_INTERVAL_TURNS = 25;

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

  const latest = await snapshotsRepository.latest(runtime.timelineId);
  // 同一 seq 的重复快照跳过（显式手动快照除外）
  if (latest && latest.seq >= seq && trigger !== "manual") return latest;

  const serialized = runtime.serialize();
  const snapshot: Snapshot = {
    id: `snap_${uuid()}`,
    worldId: runtime.worldId,
    timelineId: runtime.timelineId,
    seq,
    turnCount: state.turnCount,
    rulesetVersion: state.rulesetVersion,
    memoryIndexVersion: memoryService.index.Version,
    state: serialized,
    checksum: await checksumOf(serialized),
    createdAt: Date.now(),
    trigger,
  };
  await snapshotsRepository.put(snapshot);

  const head = await gameStatesRepository.getHead(runtime.worldId, runtime.timelineId);
  if (head) {
    await gameStatesRepository.putHead({ ...head, lastSnapshotId: snapshot.id, updatedAt: Date.now() });
  }
  return snapshot;
}

export interface SnapshotPolicyOptions {
  interval?: number;
}

/**
 * 将快照策略挂载到运行时：每次提交后按判定自动创建快照。
 * 返回卸载函数。
 */
export function attachSnapshotPolicy(runtime: GameRuntime, options: SnapshotPolicyOptions = {}): () => void {
  const interval = options.interval ?? SNAPSHOT_INTERVAL_TURNS;
  const hook = async (events: GameEvent[]): Promise<void> => {
    const trigger = classifySnapshotTrigger(events, runtime.getState().turnCount, interval);
    if (trigger) await createSnapshot(runtime, trigger);
  };
  runtime.onAfterCommit(hook);
  return () => {
    // GameRuntime 未提供移除钩子；策略钩子幂等（同 seq 跳过），此处仅作语义占位。
  };
}

export function listSnapshots(timelineId: string): Promise<Snapshot[]> {
  return snapshotsRepository.byTimeline(timelineId);
}
