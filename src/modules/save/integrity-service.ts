/**
 * 存档完整性校验、损坏诊断与修复。
 * - 校验：事件链 seq 连续、引用存在、状态机合法、知识可追溯（复用 consistency-checker）+ 快照摘要
 * - 修复：截断到最后一个连续事件前缀（丢弃损坏尾部），删除摘要不符的快照
 */

import { checksumOf } from "@/db/checksum";
import type { SaveDiagnostics } from "@/types/save";
import type { WorldId, TimelineId } from "@/types";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { rollbackTimeline } from "./timeline-manager";

/** 完整性检查：重建状态并核验事件链、引用、状态机、知识追溯与快照摘要 */
export async function checkTimelineIntegrity(worldId: WorldId, timelineId: TimelineId): Promise<SaveDiagnostics> {
  const events = await eventsRepository.byTimeline(timelineId);
  const memories = await memoriesRepository.byTimeline(timelineId);
  const problems: SaveDiagnostics["problems"] = [];

  const runtime = await GameRuntime.load(worldId, timelineId);
  if (runtime) {
    const report = runIntegrityCheck(runtime.getState(), events, memories);
    problems.push(...report.problems);
  } else {
    problems.push({ severity: "error", code: "state_unavailable", detail: "无法从事件日志重建权威状态" });
  }

  const snapshots = await snapshotsRepository.byTimeline(timelineId);
  for (const snapshot of snapshots) {
    const expected = await checksumOf(snapshot.state);
    if (expected !== snapshot.checksum) {
      problems.push({
        severity: "warning",
        code: "snapshot_checksum_mismatch",
        detail: `快照 ${snapshot.id}（seq ${snapshot.seq}）摘要不匹配，加载时将忽略并使用更早快照`,
      });
    }
  }

  return {
    timelineId,
    ok: problems.every((p) => p.severity !== "error"),
    problems,
    checkedAt: Date.now(),
  };
}

/**
 * 诊断并修复：删除摘要不符的快照；若有 seq 断裂则回档到最后一个连续前缀。
 */
export async function repairTimeline(worldId: WorldId, timelineId: TimelineId): Promise<SaveDiagnostics> {
  const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
  let expected = 1;
  let lastValid = 0;
  for (const event of events) {
    if (event.seq === expected) {
      lastValid = event.seq;
      expected += 1;
    } else {
      break;
    }
  }
  const maxSeq = events.reduce((max, e) => Math.max(max, e.seq), 0);

  let removedSnapshots = 0;
  const snapshots = await snapshotsRepository.byTimeline(timelineId);
  for (const snapshot of snapshots) {
    const expectedSum = await checksumOf(snapshot.state);
    if (expectedSum !== snapshot.checksum) {
      await snapshotsRepository.delete(snapshot.id);
      removedSnapshots += 1;
    }
  }

  let removedEvents = 0;
  let removedMemories = 0;
  if (lastValid < maxSeq) {
    const result = await rollbackTimeline(worldId, timelineId, lastValid);
    removedEvents = result.removedEvents;
    removedMemories = result.removedMemories;
    removedSnapshots += result.removedSnapshots;
  }

  const after = await checkTimelineIntegrity(worldId, timelineId);
  return {
    ...after,
    repaired: { removedEvents, removedMemories, removedSnapshots },
  };
}
