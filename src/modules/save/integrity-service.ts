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

import { checksumOf, verifySnapshotChecksum } from "@/db/checksum";
import type { RepairOptions, SaveDiagnostics, Snapshot } from "@/types/save";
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
  /**
   * 计划是否真的可执行（阶段一 P0-2）。
   *
   * `rollbackTimeline` 要求保留前缀恰为 `1..targetSeq` 的稠密序列，否则抛错；
   * 修前 `repairTimeline` 不看这个条件就先把摘要不符的快照删了，回档再抛错 ——
   * 结果是「修复失败但数据已被部分删除」。现在不可执行的计划拒绝任何删除。
   */
  executable: boolean;
  /** 不可执行的原因（可直接展示给用户） */
  blockedReason?: string;
}

/** 修复可执行性判定结果 */
export interface RepairExecutability {
  executable: boolean;
  /** 等价于「删光整条时间线」：还有事件但保留前缀为空 */
  fullWipe: boolean;
  blockedReason?: string;
}

/**
 * 判定「截断到 targetSeq」是否可执行（纯函数）。
 *
 * 与 `rollbackTimeline` 的前置校验同源：保留前缀必须恰为 `1..targetSeq` 的稠密序列
 * （无重复 seq、无空洞、末条 seq 等于 targetSeq）。额外把「保留前缀为空但仍有事件」
 * 识别为全量清除 —— 那不是修复，是不可逆的数据销毁，必须由调用方显式确认。
 */
export function evaluateRepairExecutability(
  events: ReadonlyArray<{ seq: number }>,
  targetSeq: number,
): RepairExecutability {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const fullWipe = sorted.length > 0 && targetSeq <= 0;
  if (fullWipe) {
    return {
      executable: false,
      fullWipe: true,
      blockedReason:
        `事件链的连续前缀为空：修复将删除全部 ${sorted.length} 条事件（全量清除，不可逆）。` +
        `请先导出原始数据作为备份，确认确实要清空后再显式允许全量清除。`,
    };
  }
  const kept = sorted.filter((event) => event.seq <= targetSeq);
  const keptIsPrefix =
    kept.every((event, index) => event.seq === index + 1) && (kept.at(-1)?.seq ?? 0) === targetSeq;
  if (!keptIsPrefix) {
    return {
      executable: false,
      fullWipe: false,
      blockedReason:
        `保留前缀不是 1..${targetSeq} 的稠密序列（存在重复 seq 或截断点超出实际范围），` +
        `回档会拒绝执行。请先导出原始数据备份，再核对事件链。`,
    };
  }
  return { executable: true, fullWipe: false };
}

/**
 * 从事件日志重建权威状态（失败不抛错）。
 *
 * 事件链断裂时 `GameRuntime.load` 会直接抛错（例如删掉 `CHARACTER_SPAWNED` 后
 * 归约层 `requireCharacter` 找不到角色）。诊断与修复计划必须在这种情况下
 * 仍然能产出结果，否则「最该修复的时间线」恰好修不了。
 */
async function tryLoadRuntime(worldId: WorldId, timelineId: TimelineId): Promise<GameRuntime | null> {
  try {
    return await GameRuntime.load(worldId, timelineId);
  } catch (error) {
    console.warn(`[worldloom] 无法从事件日志重建权威状态：${(error as Error).message}`);
    return null;
  }
}

/** 快照摘要是否确实损坏（算法不同时只是「不可验证」，不得当成损坏删除） */
async function isSnapshotCorrupt(snapshot: Snapshot): Promise<boolean> {
  const verdict = verifySnapshotChecksum(await checksumOf(snapshot.state), snapshot.checksum, snapshot.checksumAlg);
  return !verdict.valid && !verdict.unverifiable;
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

  const runtime = await tryLoadRuntime(worldId, timelineId);
  if (runtime) {
    const report = runIntegrityCheck(runtime.getState(), events, memories);
    problems.push(...report.problems);
  } else {
    problems.push({ severity: "error", code: "state_unavailable", detail: "无法从事件日志重建权威状态" });
  }

  const snapshots = await snapshotsRepository.byTimeline(timelineId);
  for (const snapshot of snapshots) {
    const verdict = verifySnapshotChecksum(await checksumOf(snapshot.state), snapshot.checksum, snapshot.checksumAlg);
    if (verdict.unverifiable) {
      problems.push({
        severity: "warning",
        code: "snapshot_checksum_algorithm",
        detail: `快照 ${snapshot.id}（seq ${snapshot.seq}）的摘要算法与当前环境不同，无法比对（加载时将改用事件回放）`,
      });
    } else if (!verdict.valid) {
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
  const runtime = await tryLoadRuntime(worldId, timelineId);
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
    if (await isSnapshotCorrupt(snapshot)) staleSnapshotIds.push(snapshot.id);
  }

  const removedEventCount = Math.max(0, events.filter((e) => e.seq > lastValidSeq).length);
  const executability = evaluateRepairExecutability(events, lastValidSeq);
  return {
    timelineId,
    lastValidSeq,
    maxSeq,
    removedEventCount,
    chainProblems: chain.problems,
    contentProblems,
    staleSnapshotIds,
    needed: removedEventCount > 0 || staleSnapshotIds.length > 0,
    executable: executability.executable,
    blockedReason: executability.blockedReason,
  };
}

/**
 * 诊断并修复：删除摘要不符的快照；若有 seq 断裂则回档到最后一个连续前缀。
 * 调用方应先 `planRepair` 取得计划、向用户确认并导出备份（P1-3：修复会不可逆删除尾部历史）。
 *
 * 阶段一 P0-2 闸门：
 * - 计划不可执行（保留前缀不是 `1..lastValidSeq` 稠密）时**拒绝任何删除**，
 *   连摘要不符的过期快照也不动 —— 修前会先删快照再让回档抛错，留下半修状态。
 * - `lastValidSeq === 0` 且仍有事件 = 全量清除，必须显式传 `allowFullWipe`。
 */
export async function repairTimeline(
  worldId: WorldId,
  timelineId: TimelineId,
  options: RepairOptions = {},
): Promise<SaveDiagnostics> {
  const plan = await planRepair(worldId, timelineId);
  const lastValid = plan.lastValidSeq;
  const maxSeq = plan.maxSeq;
  const fullWipe = maxSeq > 0 && lastValid <= 0;

  if (!plan.executable && !(fullWipe && options.allowFullWipe)) {
    throw new Error(
      plan.blockedReason ??
        "修复计划不可执行：请先导出原始数据作为备份，核对事件链完整性后重试。",
    );
  }

  let removedSnapshots = 0;
  let removedEvents = 0;
  let removedMemories = 0;
  if (lastValid < maxSeq) {
    const result = await rollbackTimeline(worldId, timelineId, lastValid, {
      repairDamagedLog: true, discardSnapshotIds: plan.staleSnapshotIds,
    });
    removedEvents = result.removedEvents;
    removedMemories = result.removedMemories;
    removedSnapshots = result.removedSnapshots;
  } else if (plan.staleSnapshotIds.length) {
    await snapshotsRepository.deleteMany(plan.staleSnapshotIds);
    removedSnapshots = plan.staleSnapshotIds.length;
  }

  const after = await checkTimelineIntegrity(worldId, timelineId);
  return {
    ...after,
    repaired: { removedEvents, removedMemories, removedSnapshots },
  };
}
