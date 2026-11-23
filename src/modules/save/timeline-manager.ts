/**
 * 时间线管理：回档（截断到指定 seq 并重建状态）与分支（从某 seq 派生新时间线）。
 *
 * 权威状态是事件溯源的（空状态 + 事件回放），因此隔离性以事件日志为准：
 * 分支只复制 branchFromSeq 之前的事件，父时间线日志不受影响，未来事件不会泄漏到分支。
 * 实体文档（characters/quests/items/locations）仅作查询缓存，权威状态不依赖它们。
 */

import { uuid } from "@/db/uuid";
import { assertTimelineWrite, TIMELINE_WRITE_STORES, timelineWriteFence, TimelineConflictError } from "@/db/timeline-write-fence";
import { checksumOf, inferChecksumAlgorithm } from "@/db/checksum";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import type { GameEvent } from "@/types/events";
import type { BranchOptions, GameStateHead, RollbackResult, TimelineMeta, Snapshot, NarrativeEntry } from "@/types/save";
import type { LocationRuntime, WorldId, TimelineId } from "@/types";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { GameStatesRepository } from "@/db/repositories/game-states-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { ENTITY_CACHE_STORES, ENTITY_CACHE_VERSION } from "@/db/entity-cache-key";
import { addEntityCache, replaceEntityCache } from "@/modules/engine/entity-cache";
import { adoptCachedStaticLocationIds } from "@/modules/engine/game-state";
import { countPlayerTurns } from "@/modules/engine/turn-count";
import { remapEventReferences, remapSnapshotState } from "./event-reference-remap";

import { restoreSnapshotState, restoreTimelineState, snapshotMatchesEvent } from "@/modules/engine/timeline-recovery";
import type { MemoryRecord, SummaryRecord, WorldDefinition } from "@/types";
import { normalizeWorldDefinition } from "@/modules/world/world-serializer";
import { verifyEventChain } from "@/modules/engine/event-store";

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

/** Rebuild one timeline's projections from the already verified runtime. */
export async function persistState(runtime: GameRuntime, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const state = runtime.getState();
  const fence = runtime.committedFence;
  if (state.lastEventSeq !== fence.seq) throw new TimelineConflictError();
  await runInTransaction([...TIMELINE_WRITE_STORES, ...ENTITY_CACHE_STORES], "readwrite", async tx => {
    const head = await assertTimelineWrite(tx, state.worldId, state.timelineId, fence);
    if (signal?.aborted || head?.entityCacheVersion === ENTITY_CACHE_VERSION) return;
    await replaceEntityCache(tx, state, signal);
    signal?.throwIfAborted();
    // Keep the existing revision and sequence so the caller can still commit.
    if (head) tx.objectStore("gameStates").put({ ...head, entityCacheVersion: ENTITY_CACHE_VERSION });
  });
}

function assertRoleplayRosterRetained(events: GameEvent[], targetSeq: number): void {
  const rosterEnd = events.filter((event) => event.turnId === "startup" && event.type === "CHARACTER_SPAWNED").at(-1)?.seq ?? 1;
  if (targetSeq < rosterEnd) throw new Error("纯角色扮演时间线必须保留开场角色名册，请选择更晚的序号。");
}

/**
 * 回档：截断时间线到 targetSeq，删除其后的事件/快照/叙事/记忆，并重建权威状态与状态头。
 * 返回删除统计与恢复后的回合数。
 */
export async function rollbackTimeline(
  worldId: WorldId,
  timelineId: TimelineId,
  targetSeq: number,
  options: { repairDamagedLog?: boolean; discardSnapshotIds?: string[] } = {},
): Promise<RollbackResult> {
  const range = IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]);
  const headId = GameStatesRepository.headId(worldId, timelineId);
  const [world, source, head, events, snapshots, cachedLocations] = await runInTransaction([...TIMELINE_WRITE_STORES, "snapshots", "locations"], "readonly", tx => Promise.all([
    requestToPromise(tx.objectStore("worlds").get(worldId) as IDBRequest<WorldDefinition | undefined>),
    requestToPromise(tx.objectStore("timelines").get(timelineId) as IDBRequest<TimelineMeta | undefined>),
    requestToPromise(tx.objectStore("gameStates").get(headId) as IDBRequest<GameStateHead | undefined>),
    requestToPromise(tx.objectStore("events").index("timelineId_seq").getAll(range) as IDBRequest<GameEvent[]>),
    requestToPromise(tx.objectStore("snapshots").index("timelineId_seq").getAll(range) as IDBRequest<Snapshot[]>),
    requestToPromise(tx.objectStore("locations").index("worldId_timelineId").getAll([worldId, timelineId]) as IDBRequest<LocationRuntime[]>),
  ]));
  if (!world) throw new Error("世界不存在，无法回档");
  if (source?.mode === "roleplay" && !options.repairDamagedLog) assertRoleplayRosterRetained(events, targetSeq);
  const tail = events.at(-1);
  const kept = events.filter(event => event.seq <= targetSeq);
  const removed = events.filter(event => event.seq > targetSeq);
  const damaged = head?.lastEventSeq !== (tail?.seq ?? 0) || events.some((event, index) => event.seq !== index + 1);
  const keptIsPrefix = kept.every((event, index) => event.seq === index + 1) && (kept.at(-1)?.seq ?? 0) === targetSeq;
  if (!head || !keptIsPrefix || (damaged && !options.repairDamagedLog)) {
    throw new Error("时间线事件日志与状态头不一致或已被其他标签页修改，请刷新并检查完整性后重试。");
  }

  const removedIds = new Set(removed.map(event => event.id));
  const removedTurns = new Set(removed.map(event => event.turnId));
  const discardSnapshotIds = new Set(options.discardSnapshotIds);
  const definition = normalizeWorldDefinition(world);
  const { state, snapshot } = await restoreTimelineState({
    world: definition, timelineId, mode: source?.mode, events: kept,
    snapshots: snapshots.filter(candidate => !discardSnapshotIds.has(candidate.id)),
  });
  adoptCachedStaticLocationIds(state, definition, cachedLocations, snapshot?.state.locations);
  const stores: StoreName[] = [
    ...TIMELINE_WRITE_STORES, ...ENTITY_CACHE_STORES,
    "snapshots", "narrativeHistory", "memories", "summaries", "aiProposals",
  ];
  return runInTransaction(stores, "readwrite", async tx => {
    await assertTimelineWrite(tx, worldId, timelineId, timelineWriteFence(head, tail));
    const [eventIds, timeline, currentWorld, liveSnapshots, entries, memories, summaries, proposals] = await Promise.all([
      requestToPromise(tx.objectStore("events").index("timelineId_seq").getAllKeys(range)),
      requestToPromise(tx.objectStore("timelines").get(timelineId) as IDBRequest<TimelineMeta>),
      requestToPromise(tx.objectStore("worlds").get(worldId) as IDBRequest<WorldDefinition>),
      requestToPromise(tx.objectStore("snapshots").index("timelineId_seq").getAll(range) as IDBRequest<Snapshot[]>),
      requestToPromise(tx.objectStore("narrativeHistory").index("timelineId_seq").getAll(range) as IDBRequest<NarrativeEntry[]>),
      requestToPromise(tx.objectStore("memories").index("timelineId_status").getAll(
        IDBKeyRange.bound([timelineId, ""], [timelineId, "\uffff"]),
      ) as IDBRequest<MemoryRecord[]>),
      requestToPromise(tx.objectStore("summaries").index("timelineId_fromSeq").getAll(range) as IDBRequest<SummaryRecord[]>),
      requestToPromise(tx.objectStore("aiProposals").index("timelineId").getAllKeys(timelineId)),
    ]);
    if (eventIds.length !== events.length || events.some((event, index) => event.id !== eventIds[index])) {
      throw new TimelineConflictError();
    }
    const staleMemories = memories.filter(memory => (memory.sourceSeq ?? 0) > targetSeq
      || memory.sourceEventIds.some(id => removedIds.has(id)));
    const staleMemoryIds = new Set(staleMemories.map(memory => memory.id));
    const staleSnapshots = liveSnapshots.filter(candidate => candidate.seq > targetSeq || discardSnapshotIds.has(candidate.id));

    for (const event of removed) tx.objectStore("events").delete(event.id);
    for (const candidate of staleSnapshots) tx.objectStore("snapshots").delete(candidate.id);
    for (const entry of entries) {
      if (entry.seq > targetSeq || removedTurns.has(entry.turnId) || entry.eventIds.some(id => removedIds.has(id))) {
        tx.objectStore("narrativeHistory").delete(entry.id);
      }
    }
    const memoryStore = tx.objectStore("memories");
    for (const memory of memories) {
      if (staleMemoryIds.has(memory.id)) {
        memoryStore.delete(memory.id);
      } else if (memory.supersededBy && staleMemoryIds.has(memory.supersededBy)) {
        memoryStore.put({
          ...memory, supersededBy: undefined,
          ...(memory.status === "superseded" ? { status: "active", validUntil: undefined } : {}),
        });
      }
    }
    for (const summary of summaries) {
      if (summary.toSeq > targetSeq || summary.sourceEventIds.some(id => removedIds.has(id))) {
        tx.objectStore("summaries").delete(summary.id);
      }
    }
    for (const id of proposals) tx.objectStore("aiProposals").delete(id);
    if (removed.length && timeline.contextCorrections?.length) {
      tx.objectStore("timelines").put({
        ...timeline,
        contextCorrections: timeline.contextCorrections.filter(issue => (issue.sourceSeq === undefined ? !!issue.turnId : issue.sourceSeq <= targetSeq)
          && (!issue.turnId || !removedTurns.has(issue.turnId))),
      });
    }
    const corrections = currentWorld.memoryConfig.promptCorrections;
    if (removed.length && corrections?.some(rule => rule.timelineId === timelineId)) {
      tx.objectStore("worlds").put({
        ...currentWorld,
        memoryConfig: {
          ...currentWorld.memoryConfig,
          promptCorrections: corrections.filter(rule => rule.timelineId !== timelineId
            || ((rule.sourceSeq ?? Infinity) <= targetSeq && (!rule.turnId || !removedTurns.has(rule.turnId)))),
        },
      });
    }

    await replaceEntityCache(tx, state);
    tx.objectStore("gameStates").put({
      id: headId, worldId, timelineId, revision: uuid(),
      entityCacheVersion: ENTITY_CACHE_VERSION,
      turnCount: state.turnCount, lastEventSeq: state.lastEventSeq, worldTime: state.worldTime,
      rulesetVersion: state.rulesetVersion, memoryIndexVersion: 0,
      lastSnapshotId: liveSnapshots.find(candidate => candidate.id === snapshot?.id)?.id,
      updatedAt: Date.now(),
    } satisfies GameStateHead);
    return {
      timelineId, restoredSeq: state.lastEventSeq, removedEvents: removed.length,
      removedSnapshots: staleSnapshots.length, removedMemories: staleMemories.length,
      removedProposals: proposals.length, turnCount: state.turnCount,
    };
  });
}


const BRANCH_STORES: StoreName[] = [
  "worlds", "timelines", "gameStates", "events", "snapshots", "memories", "summaries", "narrativeHistory",
];

function branchEventRange(timelineId: TimelineId, through = Infinity): IDBKeyRange {
  return IDBKeyRange.bound([timelineId, -Infinity], [timelineId, through]);
}

/** 复制指定的事件前缀及其派生记录，然后原子发布分支。 */
export async function createBranch(
  worldId: WorldId,
  sourceTimelineId: TimelineId,
  fromSeq: number,
  options: BranchOptions = {},
): Promise<TimelineMeta> {
  if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) throw new Error(`无效的分支截断序号：${fromSeq}`);
  const sourceHeadId = GameStatesRepository.headId(worldId, sourceTimelineId);
  const [worldRecord, source, head, events, snapshots, memories, summaries, narratives] = await runInTransaction(
    BRANCH_STORES,
    "readonly",
    (tx) => Promise.all([
      requestToPromise(tx.objectStore("worlds").get(worldId) as IDBRequest<WorldDefinition | undefined>),
      requestToPromise(tx.objectStore("timelines").get(sourceTimelineId) as IDBRequest<TimelineMeta | undefined>),
      requestToPromise(tx.objectStore("gameStates").get(sourceHeadId) as IDBRequest<GameStateHead | undefined>),
      requestToPromise(tx.objectStore("events").index("timelineId_seq").getAll(branchEventRange(sourceTimelineId)) as IDBRequest<GameEvent[]>),
      requestToPromise(tx.objectStore("snapshots").index("timelineId_seq").getAll(branchEventRange(sourceTimelineId, fromSeq)) as IDBRequest<Snapshot[]>),
      requestToPromise(tx.objectStore("memories").index("timelineId_status").getAll(
        IDBKeyRange.bound([sourceTimelineId, ""], [sourceTimelineId, "\uffff"]),
      ) as IDBRequest<MemoryRecord[]>),
      requestToPromise(tx.objectStore("summaries").index("timelineId_fromSeq").getAll(branchEventRange(sourceTimelineId)) as IDBRequest<SummaryRecord[]>),
      requestToPromise(tx.objectStore("narrativeHistory").index("timelineId_seq").getAll(branchEventRange(sourceTimelineId, fromSeq)) as IDBRequest<NarrativeEntry[]>),
    ]),
  );
  if (!worldRecord || !source || source.worldId !== worldId) throw new Error(`源时间线不存在：${sourceTimelineId}`);
  if (source.mode === "roleplay") assertRoleplayRosterRetained(events, fromSeq);
  const world = normalizeWorldDefinition(worldRecord);
  const kept = events.filter((event) => event.seq <= fromSeq);
  if (!verifyEventChain(kept).ok) throw new Error("分支范围内的事件链不完整，请先检查存档完整性。");

  const timelineId = `${worldId}:${uuid()}`;
  const now = Date.now();
  const timeline: TimelineMeta = {
    id: timelineId,
    worldId,
    parentTimelineId: sourceTimelineId,
    branchFromSeq: fromSeq,
    branchReason: options.reason ?? "manual",
    createdAt: now,
    label: options.label ?? `分支 @${fromSeq}`,
    ...(source.mode ? { mode: source.mode } : {}),
  };
  const eventIds = new Map(kept.map((event) => [event.id, uuid()]));
  const remapEventIds = (ids: string[]) => ids.flatMap((id) => eventIds.get(id) ?? []);
  const copiedEvents = kept.map((event) => remapEventReferences(event, worldId, timelineId, eventIds));
  const lastSeq = kept.at(-1)?.seq ?? 0;

  const memoryIds = new Map<string, string>();
  const copiedMemories: MemoryRecord[] = [];
  for (const memory of memories) {
    const sourceEventIds = remapEventIds(memory.sourceEventIds);
    if (sourceEventIds.length !== memory.sourceEventIds.length) continue;
    const id = `mem_${uuid()}`;
    memoryIds.set(memory.id, id);
    copiedMemories.push({ ...memory, id, worldId, timelineId, sourceEventIds });
  }
  for (const memory of copiedMemories) {
    if (!memory.supersededBy) continue;
    memory.supersededBy = memoryIds.get(memory.supersededBy);
    if (!memory.supersededBy && memory.status === "superseded") {
      memory.status = "active";
      memory.validUntil = undefined;
    }
  }

  const copiedSummaries = summaries.flatMap((summary) => {
    if (summary.toSeq > lastSeq) return [];
    const sourceEventIds = remapEventIds(summary.sourceEventIds);
    if (sourceEventIds.length !== summary.sourceEventIds.length) return [];
    return [{ ...summary, id: uuid(), worldId, timelineId, sourceEventIds }];
  });
  const copiedNarrative = narratives.flatMap((entry) => {
    const eventIds = remapEventIds(entry.eventIds);
    if (eventIds.length !== entry.eventIds.length) return [];
    return [{ ...entry, id: `narr_${uuid()}`, worldId, timelineId, eventIds }];
  });

  const eventsBySeq = new Map(kept.map((event) => [event.seq, event]));
  let branchSnapshot: Snapshot | undefined;
  snapshots.sort((a, b) => b.seq - a.seq || b.createdAt - a.createdAt);
  for (const snapshot of snapshots) {
    const sourceEvent = eventsBySeq.get(snapshot.seq);
    if (snapshot.seq > lastSeq || !snapshotMatchesEvent(snapshot, sourceEvent)) continue;
    if (!(await restoreSnapshotState(snapshot, world, sourceTimelineId))) continue;
    const state = remapSnapshotState(snapshot.state, worldId, timelineId, eventIds);
    const checksum = await checksumOf(state);
    branchSnapshot = {
      ...snapshot,
      id: `snap_${uuid()}`,
      worldId,
      timelineId,
      sourceEventId: sourceEvent ? eventIds.get(sourceEvent.id) : undefined,
      trigger: "manual",
      state,
      checksum,
      checksumAlg: inferChecksumAlgorithm(checksum),
      createdAt: now,
    };
    break;
  }
  const { state } = await restoreTimelineState({
    world,
    timelineId,
    mode: timeline.mode,
    events: copiedEvents,
    snapshots: branchSnapshot ? [branchSnapshot] : [],
  });
  const branchHead: GameStateHead = {
    id: GameStatesRepository.headId(worldId, timelineId),
    worldId,
    timelineId,
    lastEventSeq: state.lastEventSeq,
    lastSnapshotId: branchSnapshot?.id,
    turnCount: state.turnCount,
    worldTime: state.worldTime,
    rulesetVersion: state.rulesetVersion,
    memoryIndexVersion: 0,
    entityCacheVersion: ENTITY_CACHE_VERSION,
    revision: uuid(),
    updatedAt: now,
  };

  const sourceFence = timelineWriteFence(head, events.at(-1));
  await runInTransaction([...BRANCH_STORES, ...ENTITY_CACHE_STORES], "readwrite", async (tx) => {
    const [currentWorld] = await Promise.all([
      requestToPromise(tx.objectStore("worlds").get(worldId) as IDBRequest<WorldDefinition | undefined>),
      assertTimelineWrite(tx, worldId, sourceTimelineId, sourceFence),
    ]);
    if (!currentWorld || currentWorld.updatedAt !== worldRecord.updatedAt) {
      throw new Error("源时间线已更新，请刷新后重新创建分支。");
    }

    tx.objectStore("timelines").add(timeline);
    tx.objectStore("gameStates").add(branchHead);
    addEntityCache(tx, state);
    if (branchSnapshot) tx.objectStore("snapshots").add(branchSnapshot);
    for (const [storeName, records] of [
      ["events", copiedEvents], ["memories", copiedMemories],
      ["summaries", copiedSummaries], ["narrativeHistory", copiedNarrative],
    ] as const) {
      const store = tx.objectStore(storeName);
      for (const record of records) store.add(record);
    }
  });
  return timeline;
}
