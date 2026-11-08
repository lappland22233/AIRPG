/**
 * 时间线管理：回档（截断到指定 seq 并重建状态）与分支（从某 seq 派生新时间线）。
 *
 * 权威状态是事件溯源的（空状态 + 事件回放），因此隔离性以事件日志为准：
 * 分支只复制 branchFromSeq 之前的事件，父时间线日志不受影响，未来事件不会泄漏到分支。
 * 实体文档（characters/quests/items/locations）仅作查询缓存，权威状态不依赖它们。
 */

import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import { checksumOf, inferChecksumAlgorithm } from "@/db/checksum";
import { runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import type { GameEvent } from "@/types/events";
import type { BranchOptions, RollbackResult, TimelineMeta, Snapshot } from "@/types/save";
import type { WorldId, TimelineId } from "@/types";
import { eventsRepository } from "@/db/repositories/events-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { gameStatesRepository, GameStatesRepository } from "@/db/repositories/game-states-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { countPlayerTurns } from "@/modules/engine/turn-count";
import { remapEventReferences, remapSnapshotState } from "./event-reference-remap";
import { applyEvents, createEmptyState, deserializeState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { backfillQuestDeadlines } from "@/modules/engine/quest-deadline";

const STATE_STORES: StoreName[] = ["characters", "quests", "items", "locations", "gameStates"];

/**
 * 从事件日志推导回合数（P2-3：转发到引擎侧唯一实现）。
 * 除 CHARACTER_SPAWNED / COMBAT_STARTED 外，AI 提议落地批（`ai-prop-*`）与
 * 玩家确认单条（`ai-confirm-*`）同样不计入回合——修复回档 / 分支 / 导入后回合数被放大。
 */
export function deriveTurnCount(events: GameEvent[]): number {
  return countPlayerTurns(events);
}

/** 查询指定时间线元数据记录 */
export async function getTimeline(timelineId: string): Promise<TimelineMeta | undefined> {
  return timelinesRepository.get(timelineId);
}

/** 将运行时权威状态落库（实体文档 + 状态头），使存储与内存一致 */
export async function persistState(runtime: GameRuntime): Promise<void> {
  const state = runtime.getState();
  const latestSnapshot = await snapshotsRepository.latest(runtime.timelineId);
  await runInTransaction(STATE_STORES, "readwrite", (tx) => {
    const charStore = tx.objectStore("characters");
    for (const c of state.characters.values()) charStore.put(deepClone(c));
    const questStore = tx.objectStore("quests");
    for (const q of state.quests.values()) questStore.put(deepClone(q));
    const itemStore = tx.objectStore("items");
    for (const i of state.itemInstances.values()) itemStore.put(deepClone(i));
    const locationStore = tx.objectStore("locations");
    for (const l of state.locationRuntime.values()) locationStore.put(deepClone(l));
    tx.objectStore("gameStates").put({
      id: GameStatesRepository.headId(state.worldId, state.timelineId),
      worldId: state.worldId,
      timelineId: state.timelineId,
      turnCount: state.turnCount,
      lastEventSeq: state.lastEventSeq,
      worldTime: state.worldTime,
      rulesetVersion: state.rulesetVersion,
      memoryIndexVersion: 0,
      lastSnapshotId: latestSnapshot?.id,
      updatedAt: Date.now(),
    });
  });
}

/**
 * 回档：截断时间线到 targetSeq，删除其后的事件/快照/叙事/记忆，并重建权威状态与状态头。
 * 返回删除统计与恢复后的回合数。
 */
export async function rollbackTimeline(
  worldId: WorldId,
  timelineId: TimelineId,
  targetSeq: number,
  options: { repairDamagedLog?: boolean } = {},
): Promise<RollbackResult> {
  const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
  const kept = events.filter((e) => e.seq <= targetSeq);
  const removed = events.filter((e) => e.seq > targetSeq);
  const removedEventIds = new Set(removed.map((e) => e.id));

  const [memories, summaries, snapshots, narrative, proposals, world, head] = await Promise.all([
    memoriesRepository.byTimeline(timelineId), summariesRepository.byTimeline(timelineId),
    snapshotsRepository.byTimeline(timelineId), narrativeHistoryRepository.byTimeline(timelineId),
    aiProposalsRepository.byTimeline(timelineId), worldsRepository.get(worldId),
    gameStatesRepository.getHead(worldId, timelineId),
  ]);
  if (!world) throw new Error("世界不存在，无法回档");
  // A head read after the event read can already include another tab's commit.
  // Never prepare a rollback from a partial or internally inconsistent chain.
  const sourceSeq = events.at(-1)?.seq ?? 0;
  const damaged = head?.lastEventSeq !== sourceSeq || events.some((event, index) => event.seq !== index + 1);
  const keptIsPrefix = kept.every((event, index) => event.seq === index + 1) && (kept.at(-1)?.seq ?? 0) === targetSeq;
  if (!head || (damaged && (!options.repairDamagedLog || !keptIsPrefix))) {
    throw new Error("时间线事件日志与状态头不一致或已被其他标签页修改，请刷新并检查完整性后重试。");
  }
  const staleMemories = memories.filter((m) => m.sourceEventIds.some((id) => removedEventIds.has(id)));
  const staleMemoryIds = new Set(staleMemories.map((memory) => memory.id));
  const restoredMemories = memories.filter((memory) => !staleMemoryIds.has(memory.id) && memory.supersededBy && staleMemoryIds.has(memory.supersededBy)).map((memory) => ({
    ...memory, supersededBy: undefined,
    ...(memory.status === "superseded" ? { status: "active" as const, validUntil: undefined } : {}),
  }));
  const staleSummaries = summaries.filter(
    (s) => s.toSeq > targetSeq || s.sourceEventIds.some((id) => removedEventIds.has(id)),
  );
  const turnCount = deriveTurnCount(kept);
  const lastSeq = kept.reduce((max, e) => Math.max(max, e.seq), 0);
  const staleSnapshots = snapshots.filter((s) => s.seq > targetSeq);
  // 叙事删除改按被回档回合的 turnId 集合精确删除（避免 seq 复用导致无事件回合旁白残留）
  const removedTurnIds = new Set(removed.map((e) => e.turnId).filter(Boolean));
  const staleNarrative = narrative.filter(
    (entry) => removedTurnIds.has(entry.turnId) || entry.seq > targetSeq,
  );
  const candidates = snapshots.filter((s) => s.seq <= lastSeq).sort((a, b) => b.seq - a.seq);

  // Prepare the restored state before touching persistent data. All deletes,
  // cache updates and the state head then commit in one IndexedDB transaction.
  let state = createEmptyState(world, timelineId);
  let latestSnapshot: typeof candidates[number] | undefined;
  for (const candidate of candidates) {
    try {
      if (await checksumOf(candidate.state) !== candidate.checksum) continue;
      state = deserializeState(candidate.state, world, timelineId);
      latestSnapshot = candidate;
      break;
    } catch {
      // Like GameRuntime.load, skip corrupt snapshots and fall back to replay.
    }
  }
  if (!latestSnapshot) instantiateQuests(state);
  applyEvents(state, kept.filter((event) => event.seq > (latestSnapshot?.seq ?? 0)));
  state.lastEventSeq = lastSeq;
  state.turnCount = turnCount;
  state = backfillQuestDeadlines(state, kept, true);
  const stores: StoreName[] = [...STATE_STORES, "events", "snapshots", "narrativeHistory", "memories", "summaries", "aiProposals"];
  let concurrentCommit = false;
  try {
    await runInTransaction(stores, "readwrite", (tx) => {
    // If another tab has committed since the read, abort instead of truncating
    // an unobserved future. The transaction rollback includes all queued writes.
    const headStore = tx.objectStore("gameStates");
    const currentHead = headStore.get(GameStatesRepository.headId(worldId, timelineId));
    currentHead.onsuccess = () => {
      if (!currentHead.result || currentHead.result.lastEventSeq !== head.lastEventSeq) {
        concurrentCommit = true;
        tx.abort();
      }
    };
    // A rollback followed by new events can return to the same head sequence
    // (ABA). Compare the whole immutable event identity sequence while the
    // readwrite transaction holds the events store lock, not just the head.
    const currentEvents = tx.objectStore("events").index("timelineId_seq")
      .getAll(IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]));
    currentEvents.onsuccess = () => {
      const actual = currentEvents.result as GameEvent[];
      if (actual.length !== events.length || actual.some((event, index) =>
        event.id !== events[index].id || event.seq !== events[index].seq
      )) {
        concurrentCommit = true;
        tx.abort();
      }
    };
    for (const event of removed) tx.objectStore("events").delete(event.id);
    for (const snapshot of staleSnapshots) tx.objectStore("snapshots").delete(snapshot.id);
    for (const entry of staleNarrative) tx.objectStore("narrativeHistory").delete(entry.id);
    for (const memory of staleMemories) tx.objectStore("memories").delete(memory.id);
    for (const memory of restoredMemories) tx.objectStore("memories").put(deepClone(memory));
    for (const summary of staleSummaries) tx.objectStore("summaries").delete(summary.id);
    for (const proposal of proposals) tx.objectStore("aiProposals").delete(proposal.id);

    // 清理被截断事件新生成的孤儿实体（防止按索引查询时出现幽灵实体）
    const charStore = tx.objectStore("characters");
    const charKeys = charStore.index("timelineId").getAllKeys(timelineId);
    charKeys.onsuccess = () => {
      for (const id of charKeys.result as string[]) {
        if (!state.characters.has(id)) charStore.delete(id);
      }
    };
    const questStore = tx.objectStore("quests");
    const questKeys = questStore.index("timelineId").getAllKeys(timelineId);
    questKeys.onsuccess = () => {
      for (const id of questKeys.result as string[]) {
        if (!state.quests.has(id)) questStore.delete(id);
      }
    };
    const itemStore = tx.objectStore("items");
    const itemKeys = itemStore.index("timelineId").getAllKeys(timelineId);
    itemKeys.onsuccess = () => {
      for (const id of itemKeys.result as string[]) {
        if (!state.itemInstances.has(id)) itemStore.delete(id);
      }
    };
    const locStore = tx.objectStore("locations");
    const locKeys = locStore.index("timelineId").getAllKeys(timelineId);
    locKeys.onsuccess = () => {
      for (const id of locKeys.result as string[]) {
        if (!state.locationRuntime.has(id)) locStore.delete(id);
      }
    };

    for (const c of state.characters.values()) charStore.put(deepClone(c));
    for (const q of state.quests.values()) questStore.put(deepClone(q));
    for (const i of state.itemInstances.values()) itemStore.put(deepClone(i));
    for (const l of state.locationRuntime.values()) locStore.put(deepClone(l));
    headStore.put({
      id: GameStatesRepository.headId(worldId, timelineId), worldId, timelineId,
      turnCount, lastEventSeq: lastSeq, worldTime: state.worldTime,
      rulesetVersion: state.rulesetVersion, memoryIndexVersion: 0,
      lastSnapshotId: latestSnapshot?.id, updatedAt: Date.now(),
    });
    });
  } catch (error) {
    if (concurrentCommit) throw new Error("时间线已被其他标签页修改，请刷新后重新回档。");
    throw error;
  }

  return {
    timelineId,
    restoredSeq: lastSeq,
    removedEvents: removed.length,
    removedSnapshots: staleSnapshots.length,
    removedMemories: staleMemories.length,
    removedProposals: proposals.length,
    turnCount,
  };
}

/**
 * 分支：从 sourceTimelineId 的 fromSeq 派生新时间线。
 * 复制 ≤ fromSeq 的事件（重新分配事件 ID，保留 seq）与其派生的记忆/摘要；
 * 不复制快照（分支首次加载由事件回放重建）。
 */
export async function createBranch(
  worldId: WorldId,
  sourceTimelineId: TimelineId,
  fromSeq: number,
  options: BranchOptions = {},
): Promise<TimelineMeta> {
  const sourceTimeline = await timelinesRepository.get(sourceTimelineId);
  if (!sourceTimeline) {
    throw new Error(`源时间线不存在：${sourceTimelineId}`);
  }
  if (fromSeq < 0) {
    throw new Error(`无效的分支截断序号：${fromSeq}`);
  }

  const newTimelineId = `${worldId}:${uuid()}`;
  const sourceEvents = (await eventsRepository.byTimeline(sourceTimelineId)).sort((a, b) => a.seq - b.seq);
  const kept = sourceEvents.filter((e) => e.seq <= fromSeq);

  const eventIdMap = new Map<string, string>(kept.map((event) => [event.id, uuid()]));
  const copiedEvents: GameEvent[] = kept.map((event) => remapEventReferences(event, worldId, newTimelineId, eventIdMap));
  const lastSeq = copiedEvents.reduce((max, event) => Math.max(max, event.seq), 0);

  const written = {
    events: [] as string[],
    memories: [] as string[],
    summaries: [] as string[],
    narratives: [] as string[],
    snapshotId: undefined as string | undefined,
    headId: undefined as string | undefined,
    timelineId: newTimelineId,
  };

  try {
    const timeline: TimelineMeta = {
      id: newTimelineId,
      worldId,
      parentTimelineId: sourceTimelineId,
      branchFromSeq: fromSeq,
      branchReason: options.reason ?? "manual",
      createdAt: Date.now(),
      label: options.label ?? `分支 @${fromSeq}`,
    };
    await timelinesRepository.put(timeline);

    if (copiedEvents.length > 0) {
      await eventsRepository.putMany(copiedEvents);
      written.events.push(...copiedEvents.map((e) => e.id));
    }

    // 记忆：仅复制来源事件全部保留的条目，并重写事件引用与取代指针
    const memories = await memoriesRepository.byTimeline(sourceTimelineId);
    const memoryIdMap = new Map<string, string>();
    const memoryCopies = [];
    for (const m of memories) {
      const mapped = m.sourceEventIds.map((id) => eventIdMap.get(id)).filter((x): x is string => !!x);
      if (m.sourceEventIds.length > 0 && mapped.length !== m.sourceEventIds.length) continue;
      const newId = `mem_${uuid()}`;
      memoryIdMap.set(m.id, newId);
      memoryCopies.push({ ...deepClone(m), id: newId, worldId, timelineId: newTimelineId, sourceEventIds: mapped });
    }
    for (const m of memoryCopies) {
      if (m.supersededBy) {
        const successor = memoryIdMap.get(m.supersededBy);
        m.supersededBy = successor;
        if (!successor && m.status === "superseded") { m.status = "active"; m.validUntil = undefined; }
      }
    }
    if (memoryCopies.length > 0) {
      await memoriesRepository.putMany(memoryCopies);
      written.memories.push(...memoryCopies.map((m) => m.id));
    }

    // 摘要的正文覆盖整个区间，不能仅靠关键事件来源判断是否跨过分支点。
    const summaries = await summariesRepository.byTimeline(sourceTimelineId);
    const summaryCopies = [];
    for (const s of summaries) {
      if (s.toSeq > lastSeq) continue;
      const mapped = s.sourceEventIds.map((id) => eventIdMap.get(id)).filter((x): x is string => !!x);
      if (s.sourceEventIds.length > 0 && mapped.length !== s.sourceEventIds.length) continue;
      summaryCopies.push({ ...deepClone(s), id: uuid(), worldId, timelineId: newTimelineId, sourceEventIds: mapped });
    }
    if (summaryCopies.length > 0) {
      await summariesRepository.putMany(summaryCopies);
      written.summaries.push(...summaryCopies.map((s) => s.id));
    }

    // 叙事历史：复制 ≤ fromSeq 的历史条目，重写事件引用与新时间线 ID
    const narratives = await narrativeHistoryRepository.byTimeline(sourceTimelineId);
    const narrativeCopies = [];
    for (const n of narratives) {
      if (n.seq > fromSeq) continue;
      const mappedEventIds = n.eventIds.map((id) => eventIdMap.get(id)).filter((x): x is string => !!x);
      if (n.eventIds.length > 0 && mappedEventIds.length === 0) continue;
      narrativeCopies.push({
        ...deepClone(n),
        id: `narr_${uuid()}`,
        worldId,
        timelineId: newTimelineId,
        eventIds: mappedEventIds,
      });
    }
    if (narrativeCopies.length > 0) {
      await narrativeHistoryRepository.putMany(narrativeCopies);
      written.narratives.push(...narrativeCopies.map((n) => n.id));
    }

    // 继承父时间线有效快照，避免分支加载时从 seq 1 全量回放数千事件导致主线程卡顿
    const sourceSnapshots = (await snapshotsRepository.byTimeline(sourceTimelineId))
      .filter((s) => s.seq <= fromSeq)
      .sort((a, b) => b.seq - a.seq);
    let branchSnapshotId: string | undefined;
    let branchSnapshotWorldTime: number | undefined;
    if (sourceSnapshots.length > 0) {
      const baseSnapshot = sourceSnapshots[0];
      const remappedState = remapSnapshotState(baseSnapshot.state, worldId, newTimelineId, eventIdMap);
      const checksum = await checksumOf(remappedState);
      const branchSnapshot: Snapshot = {
        id: `snap_${uuid()}`,
        worldId,
        timelineId: newTimelineId,
        seq: baseSnapshot.seq,
        turnCount: baseSnapshot.turnCount,
        rulesetVersion: baseSnapshot.rulesetVersion,
        memoryIndexVersion: baseSnapshot.memoryIndexVersion,
        trigger: "manual",
        state: remappedState,
        checksum,
        checksumAlg: inferChecksumAlgorithm(checksum),
        createdAt: Date.now(),
      };
      await snapshotsRepository.put(branchSnapshot);
      branchSnapshotId = branchSnapshot.id;
      branchSnapshotWorldTime = baseSnapshot.state.worldTime;
      written.snapshotId = branchSnapshot.id;
    }

    // 状态头（turnCount 由事件推导），随后事件回放重建并落库
    const world = await worldsRepository.get(worldId);
    const headId = GameStatesRepository.headId(worldId, newTimelineId);
    await gameStatesRepository.putHead({
      id: headId,
      worldId,
      timelineId: newTimelineId,
      turnCount: deriveTurnCount(copiedEvents),
      lastEventSeq: lastSeq,
      worldTime: branchSnapshotWorldTime ?? world?.ruleset.time.startWorldTime ?? 0,
      rulesetVersion: world?.ruleset.version ?? 1,
      memoryIndexVersion: 0,
      lastSnapshotId: branchSnapshotId,
      updatedAt: Date.now(),
    });
    written.headId = headId;

    const runtime = await GameRuntime.load(worldId, newTimelineId);
    if (runtime) await persistState(runtime);

    return timeline;
  } catch (error) {
    try {
      if (written.events.length > 0) await eventsRepository.deleteMany(written.events);
      if (written.memories.length > 0) await memoriesRepository.deleteMany(written.memories);
      if (written.summaries.length > 0) await summariesRepository.deleteMany(written.summaries);
      if (written.narratives.length > 0) await narrativeHistoryRepository.deleteMany(written.narratives);
      if (written.snapshotId) await snapshotsRepository.delete(written.snapshotId);
      if (written.headId) await gameStatesRepository.delete(written.headId);
      await timelinesRepository.delete(written.timelineId);
    } catch (cleanupError) {
      console.error("[worldloom] 分支失败补偿回滚异常：", cleanupError);
    }
    throw error;
  }
}
