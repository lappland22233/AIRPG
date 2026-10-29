/**
 * 存档完整性校验、损坏诊断与修复。
 * - 校验：事件链 seq 连续 + ID 唯一、引用存在、状态机合法、知识可追溯（复用 consistency-checker）+ 快照摘要
 * - 计划：`planRepair` 只读地给出「会删什么」，供 UI 二次确认与备份（不写库）
 * - 修复：截断到最后一个连续事件前缀（丢弃损坏尾部），删除摘要不符的快照
 *
 * 问题分类（P1-3）：`seq_gap` / `duplicate_event_id` = 事件链结构性跳号，
 * 其余（引用、状态机、知识、快照摘要）为内容损坏——两者在诊断里分别标注，
 * 修复流程要求先导出备份再执行。
 */

import { checksumOf } from "@/db/checksum";
import type { SaveDiagnostics } from "@/types/save";
import type { WorldId, TimelineId } from "@/types";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { verifyEventChain } from "@/modules/engine/event-store";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { rollbackTimeline } from "./timeline-manager";

/** 事件链结构性问题的 code（与内容损坏区分；见 consistency-checker.checkEventChain） */
const CHAIN_PROBLEM_CODES = new Set(["seq_gap", "duplicate_event"]);

/** 修复计划（只读产物）：说明修复会删除哪些数据，供二次确认与备份 */
export interface RepairPlan {
  timelineId: TimelineId;
  /** 最后一个连续前缀的 seq（截断点） */
  lastValidSeq: number;
  maxSeq: number;
  /** 将被删除的事件数（maxSeq 之后 / 断裂点之后） */
  removedEventCount: number;
  /** 结构性跳号问题（seq 不连续 / 重复事件 ID） */
  chainProblems: string[];
  /** 内容损坏问题（引用、状态机、知识、快照摘要） */
  contentProblems: SaveDiagnostics["problems"];
  /** 摘要不符、将被删除的快照 */
  staleSnapshotIds: string[];
  /** 是否需要执行任何写入 */
  needed: boolean;
}

/** 完整性检查：重建状态并核验事件链、引用、状态机、知识追溯与快照摘要 */
export async function checkTimelineIntegrity(worldId: WorldId, timelineId: TimelineId): Promise<SaveDiagnostics> {
  const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
  const memories = await memoriesRepository.byTimeline(timelineId);
  const problems: SaveDiagnostics["problems"] = [];

  // 事件链结构（跳号 / 重复 ID）：与内容损坏分开标注
  const chain = verifyEventChain(events);
  for (const problem of chain.problems) {
    problems.push({ severity: "error", code: "seq_gap", detail: problem });
  }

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
 * 生成修复计划（**只读**，不写库）：
 * 区分「跳号」（截断即可）与「内容损坏」（引用/状态机/知识，截断不一定能修好），
 * 并列出将被删除的事件数与快照，供 UI 二次确认 + 备份导出。
 */
export async function planRepair(worldId: WorldId, timelineId: TimelineId): Promise<RepairPlan> {
  const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
  const chain = verifyEventChain(events);
  const lastValidSeq = chain.lastValidSeq;
  const maxSeq = events.reduce((max, e) => Math.max(max, e.seq), 0);

  const contentProblems: SaveDiagnostics["problems"] = [];
  const runtime = await GameRuntime.load(worldId, timelineId);
  if (!runtime) {
    contentProblems.push({ severity: "error", code: "state_unavailable", detail: "无法从事件日志重建权威状态" });
  }
  const memories = await memoriesRepository.byTimeline(timelineId);
  if (runtime) {
    // 事件链问题已由 chainProblems 单独归类，这里只留内容损坏（引用/状态机/知识/数量）
    contentProblems.push(
      ...runIntegrityCheck(runtime.getState(), events, memories).problems.filter(
        (p) => !CHAIN_PROBLEM_CODES.has(p.code),
      ),
    );
  }

  const staleSnapshotIds: string[] = [];
  for (const snapshot of await snapshotsRepository.byTimeline(timelineId)) {
    if ((await checksumOf(snapshot.state)) !== snapshot.checksum) staleSnapshotIds.push(snapshot.id);
  }

  const removedEventCount = Math.max(0, events.filter((e) => e.seq > lastValidSeq).length);
  return {
    timelineId,
    lastValidSeq,
    maxSeq,
    removedEventCount,
    chainProblems: chain.problems,
    contentProblems,
    staleSnapshotIds,
    needed: removedEventCount > 0 || staleSnapshotIds.length > 0,
  };
}

/**
 * 诊断并修复：删除摘要不符的快照；若有 seq 断裂则回档到最后一个连续前缀。
 * 调用方应先 `planRepair` 取得计划、向用户确认并导出备份（P1-3：修复会不可逆删除尾部历史）。
 */
export async function repairTimeline(worldId: WorldId, timelineId: TimelineId): Promise<SaveDiagnostics> {
  const plan = await planRepair(worldId, timelineId);
  const lastValid = plan.lastValidSeq;
  const maxSeq = plan.maxSeq;

  let removedSnapshots = plan.staleSnapshotIds.length;
  for (const snapshotId of plan.staleSnapshotIds) {
    await snapshotsRepository.delete(snapshotId);
  }

  let removedEvents = 0;
  let removedMemories = 0;
  if (lastValid < maxSeq) {
    const result = await rollbackTimeline(worldId, timelineId, lastValid, { repairDamagedLog: true });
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
