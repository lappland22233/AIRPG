/** Delete timeline and world records using the same transaction as their scope lookups. */
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import type { SaveSlot, TimelineMeta } from "@/types/save";
import { mainTimelineId } from "@/db/repositories/timelines-repository";

interface TimelineDeletionCounts {
  eventsDeleted: number;
  snapshotsDeleted: number;
  memoriesDeleted: number;
  narrativesDeleted: number;
  proposalsDeleted: number;
  charactersDeleted: number;
  locationsDeleted: number;
  itemsDeleted: number;
  questsDeleted: number;
  summariesDeleted: number;
  gameStatesDeleted: number;
  saveSlotsDeleted: number;
}

export interface CascadeDeleteReport extends TimelineDeletionCounts {
  worldId: string;
  timelinesDeleted: number;
  requestLogsDeleted: number;
  aiConfigsDeleted: number;
  pluginDataDeleted: number;
}

export interface TimelineCascadeDeleteReport extends TimelineDeletionCounts {
  timelineId: string;
  timelineDeleted: boolean;
}

const HISTORY_STORES = [
  ["events", "timelineId_seq", "eventsDeleted"],
  ["snapshots", "timelineId_seq", "snapshotsDeleted"],
  ["memories", "timelineId_status", "memoriesDeleted"],
  ["narrativeHistory", "timelineId_seq", "narrativesDeleted"],
  ["summaries", "timelineId_fromSeq", "summariesDeleted"],
] as const;

const ENTITY_STORES = [
  ["characters", "charactersDeleted"],
  ["locations", "locationsDeleted"],
  ["items", "itemsDeleted"],
  ["quests", "questsDeleted"],
] as const;

const SCOPED_STORES = [
  ["gameStates", "gameStatesDeleted"],
  ["aiProposals", "proposalsDeleted"],
] as const;

const TIMELINE_STORES: StoreName[] = [
  "worlds", "timelines", "saveSlots", "requestLogs",
  ...HISTORY_STORES.map(([store]) => store),
  ...ENTITY_STORES.map(([store]) => store),
  ...SCOPED_STORES.map(([store]) => store),
];
const WORLD_STORES: StoreName[] = [...TIMELINE_STORES, "aiConfigs", "pluginData"];

function emptyCounts(): TimelineDeletionCounts {
  return {
    eventsDeleted: 0, snapshotsDeleted: 0, memoriesDeleted: 0, narrativesDeleted: 0,
    summariesDeleted: 0, proposalsDeleted: 0, charactersDeleted: 0, locationsDeleted: 0,
    itemsDeleted: 0, questsDeleted: 0, gameStatesDeleted: 0, saveSlotsDeleted: 0,
  };
}

function sequenceRange(scope: string): IDBKeyRange {
  return IDBKeyRange.bound([scope, -Infinity], [scope, Infinity]);
}

async function deleteIndexed(
  tx: IDBTransaction,
  storeName: StoreName,
  index: string,
  range: IDBValidKey | IDBKeyRange,
): Promise<number> {
  const store = tx.objectStore(storeName);
  const keys = await requestToPromise(store.index(index).getAllKeys(range));
  for (const key of keys) store.delete(key);
  return keys.length;
}

async function deleteTimelineHistory(tx: IDBTransaction, timelineId: string, counts: TimelineDeletionCounts): Promise<void> {
  for (const [store, index, count] of HISTORY_STORES) {
    const range = index === "timelineId_status"
      ? IDBKeyRange.bound([timelineId, ""], [timelineId, "\uffff"])
      : sequenceRange(timelineId);
    counts[count] += await deleteIndexed(tx, store, index, range);
  }
}

export async function purgeWorldCascade(worldId: string): Promise<CascadeDeleteReport> {
  return runInTransaction(WORLD_STORES, "readwrite", async (tx) => {
    const timelines = tx.objectStore("timelines");
    const timelineIds = await requestToPromise(timelines.index("worldId").getAllKeys(worldId)) as string[];
    const report: CascadeDeleteReport = {
      ...emptyCounts(), worldId, timelinesDeleted: timelineIds.length,
      requestLogsDeleted: 0, aiConfigsDeleted: 0, pluginDataDeleted: 0,
    };

    for (const timelineId of timelineIds) {
      await deleteTimelineHistory(tx, timelineId, report);
      timelines.delete(timelineId);
    }
    for (const [store, count] of [...ENTITY_STORES, ...SCOPED_STORES]) {
      report[count] = await deleteIndexed(tx, store, "worldId", worldId);
    }
    report.saveSlotsDeleted = await deleteIndexed(tx, "saveSlots", "worldId", worldId);
    report.aiConfigsDeleted = await deleteIndexed(tx, "aiConfigs", "worldId", worldId);
    report.pluginDataDeleted = await deleteIndexed(tx, "pluginData", "worldId", worldId);
    report.requestLogsDeleted = await deleteIndexed(tx, "requestLogs", "worldId_createdAt", sequenceRange(worldId));
    tx.objectStore("worlds").delete(worldId);
    return report;
  });
}

export async function purgeTimelineCascade(worldId: string, timelineId: string): Promise<TimelineCascadeDeleteReport> {
  if (timelineId === mainTimelineId(worldId) || timelineId === "main") throw new Error("主时间线禁止级联删除");

  return runInTransaction(TIMELINE_STORES, "readwrite", async (tx) => {
    const timelines = tx.objectStore("timelines");
    const timeline = await requestToPromise(timelines.get(timelineId) as IDBRequest<TimelineMeta | undefined>);
    const report: TimelineCascadeDeleteReport = { ...emptyCounts(), timelineId, timelineDeleted: false };
    if (!timeline) return report;
    if (timeline.worldId !== worldId) throw new Error("所选时间线不属于此世界");

    await deleteTimelineHistory(tx, timelineId, report);
    for (const [store, count] of ENTITY_STORES) {
      report[count] = await deleteIndexed(tx, store, "worldId_timelineId", [worldId, timelineId]);
    }
    for (const [store, count] of SCOPED_STORES) {
      report[count] = await deleteIndexed(tx, store, "timelineId", timelineId);
    }
    await deleteIndexed(tx, "requestLogs", "timelineId", timelineId);

    const slots = tx.objectStore("saveSlots");
    const worldSlots = await requestToPromise(slots.index("worldId").getAll(worldId) as IDBRequest<SaveSlot[]>);
    for (const slot of worldSlots) {
      if (slot.timelineId !== timelineId) continue;
      slots.delete(slot.id);
      report.saveSlotsDeleted += 1;
    }
    const relatives = await requestToPromise(timelines.index("worldId").getAll(worldId) as IDBRequest<TimelineMeta[]>);
    for (const child of relatives) {
      if (child.parentTimelineId === timelineId) {
        timelines.put({ ...child, parentTimelineId: undefined, branchFromSeq: undefined });
      }
    }
    timelines.delete(timelineId);
    return { ...report, timelineDeleted: true };
  });
}
