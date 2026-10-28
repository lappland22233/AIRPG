/**
 * 时间线管理：回档（截断到指定 seq 并重建状态）与分支（从某 seq 派生新时间线）。
 *
 * 权威状态是事件溯源的（空状态 + 事件回放），因此隔离性以事件日志为准：
 * 分支只复制 branchFromSeq 之前的事件，父时间线日志不受影响，未来事件不会泄漏到分支。
 * 实体文档（characters/quests/items/locations）仅作查询缓存，权威状态不依赖它们。
 */

import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import { runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import type { GameEvent } from "@/types/events";
import type { BranchOptions, RollbackResult, TimelineMeta } from "@/types/save";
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
import { remapEventReferences } from "./event-reference-remap";

const STATE_STORES: StoreName[] = ["characters", "quests", "items", "locations", "gameStates"];

/**
 * 从事件日志推导回合数（P2-3：转发到引擎侧唯一实现）。
 * 除 CHARACTER_SPAWNED / COMBAT_STARTED 外，AI 提议落地批（`ai-prop-*`）与
 * 玩家确认单条（`ai-confirm-*`）同样不计入回合——修复回档 / 分支 / 导入后回合数被放大。
 */
export function deriveTurnCount(events: GameEvent[]): number {
  return countPlayerTurns(events);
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
): Promise<RollbackResult> {
  const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
  const kept = events.filter((e) => e.seq <= targetSeq);
  const removed = events.filter((e) => e.seq > targetSeq);
  const removedEventIds = new Set(removed.map((e) => e.id));

  if (removed.length > 0) await eventsRepository.deleteMany(removed.map((e) => e.id));
  const removedSnapshots = await snapshotsRepository.deleteAfterSeq(timelineId, targetSeq);
  await narrativeHistoryRepository.deleteAfterSeq(timelineId, targetSeq);

  const memories = await memoriesRepository.byTimeline(timelineId);
  const staleMemories = memories.filter((m) => m.sourceEventIds.some((id) => removedEventIds.has(id)));
  if (staleMemories.length > 0) await memoriesRepository.deleteMany(staleMemories.map((m) => m.id));
  const staleMemoryIds = new Set(staleMemories.map((m) => m.id));
  const restoredMemories = memories.filter((memory) => !staleMemoryIds.has(memory.id) && memory.supersededBy && staleMemoryIds.has(memory.supersededBy));
  for (const memory of restoredMemories) {
    memory.supersededBy = undefined;
    if (memory.status === "superseded") { memory.status = "active"; memory.validUntil = undefined; }
  }
  if (restoredMemories.length > 0) await memoriesRepository.putMany(restoredMemories);

  const summaries = await summariesRepository.byTimeline(timelineId);
  const staleSummaries = summaries.filter(
    (s) => s.toSeq > targetSeq || s.sourceEventIds.some((id) => removedEventIds.has(id)),
  );
  if (staleSummaries.length > 0) await summariesRepository.deleteMany(staleSummaries.map((s) => s.id));

  // P1-8：待确认的 AI 提议断言的是「回档点之前那个未来」的状态，回档后必须整批清理。
  // 否则玩家不做任何行动就能直接确认旧卡片，把它落进已回档的时间线（引用了不存在的事件）。
  const removedProposals = await aiProposalsRepository.deleteByTimeline(timelineId);

  const turnCount = deriveTurnCount(kept);
  const lastSeq = kept.reduce((max, e) => Math.max(max, e.seq), 0);
  const world = await worldsRepository.get(worldId);
  const latestSnapshot = await snapshotsRepository.latestAtOrBefore(timelineId, targetSeq);

  const head = await gameStatesRepository.getHead(worldId, timelineId);
  await gameStatesRepository.putHead({
    id: GameStatesRepository.headId(worldId, timelineId),
    worldId,
    timelineId,
    turnCount,
    lastEventSeq: lastSeq,
    worldTime: head?.worldTime ?? world?.ruleset.time.startWorldTime ?? 0,
    rulesetVersion: world?.ruleset.version ?? head?.rulesetVersion ?? 1,
    memoryIndexVersion: 0,
    lastSnapshotId: latestSnapshot?.id,
    updatedAt: Date.now(),
  });

  // 事件溯源重建并落库（含修正后的 turnCount/worldTime）
  const runtime = await GameRuntime.load(worldId, timelineId);
  if (runtime) await persistState(runtime);

  return {
    timelineId,
    restoredSeq: lastSeq,
    removedEvents: removed.length,
    removedSnapshots,
    removedMemories: staleMemories.length,
    removedProposals,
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
  const newTimelineId = `${worldId}:${uuid()}`;
  const sourceEvents = (await eventsRepository.byTimeline(sourceTimelineId)).sort((a, b) => a.seq - b.seq);
  const kept = sourceEvents.filter((e) => e.seq <= fromSeq);

  const eventIdMap = new Map<string, string>(kept.map((event) => [event.id, uuid()]));
  const copiedEvents: GameEvent[] = kept.map((event) => remapEventReferences(event, worldId, newTimelineId, eventIdMap));
  const lastSeq = copiedEvents.reduce((max, event) => Math.max(max, event.seq), 0);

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
  if (copiedEvents.length > 0) await eventsRepository.putMany(copiedEvents);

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
  if (memoryCopies.length > 0) await memoriesRepository.putMany(memoryCopies);

  // 摘要的正文覆盖整个区间，不能仅靠关键事件来源判断是否跨过分支点。
  const summaries = await summariesRepository.byTimeline(sourceTimelineId);
  const summaryCopies = [];
  for (const s of summaries) {
    if (s.toSeq > lastSeq) continue;
    const mapped = s.sourceEventIds.map((id) => eventIdMap.get(id)).filter((x): x is string => !!x);
    if (s.sourceEventIds.length > 0 && mapped.length !== s.sourceEventIds.length) continue;
    summaryCopies.push({ ...deepClone(s), id: uuid(), worldId, timelineId: newTimelineId, sourceEventIds: mapped });
  }
  if (summaryCopies.length > 0) await summariesRepository.putMany(summaryCopies);

  // 状态头（turnCount 由事件推导），随后事件回放重建并落库
  const world = await worldsRepository.get(worldId);
  await gameStatesRepository.putHead({
    id: GameStatesRepository.headId(worldId, newTimelineId),
    worldId,
    timelineId: newTimelineId,
    turnCount: deriveTurnCount(copiedEvents),
    lastEventSeq: lastSeq,
    worldTime: world?.ruleset.time.startWorldTime ?? 0,
    rulesetVersion: world?.ruleset.version ?? 1,
    memoryIndexVersion: 0,
    updatedAt: Date.now(),
  });

  const runtime = await GameRuntime.load(worldId, newTimelineId);
  if (runtime) await persistState(runtime);

  return timeline;
}
