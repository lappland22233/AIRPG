/**
 * 存档服务：全量 SaveFile 收集/导出、八步校验导入（分块写入）、
 * 手动快照、回档、分支、完整性诊断的统一门面。
 */

import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import type { GameEvent } from "@/types/events";
import type {
  BranchOptions,
  ImportOptions,
  RollbackResult,
  SaveDiagnostics,
  SaveFile,
  SaveImportResult,
  SerializedGameState,
  TimelineMeta,
  WorldId,
  TimelineId,
} from "@/types/save";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { timelinesRepository, mainTimelineId } from "@/db/repositories/timelines-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { saveSlotsRepository } from "@/db/repositories/save-slots-repository";
import { pluginDataRepository, pluginDataId } from "@/db/repositories/plugin-data-repository";
import { pluginInstancesRepository } from "@/db/repositories/plugin-instances-repository";
import { gameStatesRepository, GameStatesRepository } from "@/db/repositories/game-states-repository";
import { createEmptyState, serializeState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { computeSaveChecksum, validateSaveFile } from "./save-validator";
import { ENGINE_VERSION, SAVE_FORMAT_VERSION } from "./save-format";
import { createSnapshot } from "./snapshot-manager";
import { createBranch, deriveTurnCount, persistState, rollbackTimeline } from "./timeline-manager";
import { checkTimelineIntegrity, planRepair, repairTimeline, type RepairPlan } from "./integrity-service";

/** 收集插件数据（按各插件 manifest.saveData 策略：included 导出 / excluded·redacted 丢弃） */
async function collectPluginData(): Promise<Record<string, Record<string, unknown>>> {
  const instances = await pluginInstancesRepository.getAll();
  const policy = new Map(instances.map((i) => [i.id, i.manifest.saveData]));
  const records = await pluginDataRepository.getAll();
  const out: Record<string, Record<string, unknown>> = {};
  for (const record of records) {
    const policyValue = policy.get(record.pluginId) ?? "included";
    if (policyValue === "excluded" || policyValue === "redacted") continue;
    (out[record.pluginId] ??= {})[record.key] = record.value;
  }
  return out;
}

/** 收集世界/时间线的全量存档内容（不含 API 密钥；插件数据按策略处理） */
export async function collectSaveFile(worldId: WorldId, timelineId: TimelineId): Promise<SaveFile> {
  const world = await worldsRepository.get(worldId);
  if (!world) throw new Error(`世界不存在：${worldId}`);
  const timelines = await timelinesRepository.byWorld(worldId);
  const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
  const memories = await memoriesRepository.byTimeline(timelineId);
  const summaries = await summariesRepository.byTimeline(timelineId);
  const snapshots = await snapshotsRepository.byTimeline(timelineId);
  const narrativeHistory = await narrativeHistoryRepository.byTimeline(timelineId);

  const runtime = await GameRuntime.load(worldId, timelineId);
  let gameState: SerializedGameState;
  if (runtime) {
    gameState = runtime.serialize();
  } else {
    const state = createEmptyState(world, timelineId);
    instantiateQuests(state);
    gameState = serializeState(state);
  }

  const withoutChecksum = {
    formatVersion: SAVE_FORMAT_VERSION,
    exportedAt: Date.now(),
    meta: { engineVersion: ENGINE_VERSION, turnCount: gameState.turnCount },
    world: deepClone(world),
    timelines: timelines.map((t) => deepClone(t)),
    activeTimelineId: timelineId,
    events: events.map((e) => deepClone(e)),
    memories: memories.map((m) => deepClone(m)),
    summaries: summaries.map((s) => deepClone(s)),
    snapshots: snapshots.map((s) => deepClone(s)),
    narrativeHistory: narrativeHistory.map((n) => deepClone(n)),
    gameState,
    pluginData: await collectPluginData(),
  } as Omit<SaveFile, "checksum">;

  const save: SaveFile = { ...withoutChecksum, checksum: await computeSaveChecksum({ ...withoutChecksum, checksum: "" }) };
  return save;
}

/** 导出为 JSON 字符串（pretty） */
export async function exportSaveJson(worldId: WorldId, timelineId: TimelineId): Promise<string> {
  const save = await collectSaveFile(worldId, timelineId);
  return JSON.stringify(save, null, 2);
}

async function writeChunks<T>(items: T[], size: number, write: (batch: T[]) => Promise<void>): Promise<void> {
  const chunk = Math.max(1, size);
  for (let i = 0; i < items.length; i += chunk) {
    await write(items.slice(i, i + chunk));
  }
}

/** 导入 SaveFile（已通过八步校验）：分块写入并重建权威状态 */
export async function importSaveFile(input: string | unknown, options: ImportOptions = {}): Promise<SaveImportResult> {
  const { validation, save } = await validateSaveFile(input);
  if (!validation.ok || !save) {
    throw new Error(`存档校验失败：${validation.errors.join("；")}`);
  }
  const chunkSize = options.chunkSize ?? 500;
  const progress = options.onProgress ?? (() => {});
  const warnings = [...validation.warnings];

  const originalWorldId = save.world.id;
  let world = deepClone(save.world);
  let renamed = false;
  if (await worldsRepository.get(world.id)) {
    world = { ...world, id: uuid(), name: `${world.name}（导入副本）`, updatedAt: Date.now() };
    renamed = true;
    warnings.push("已存在同 ID 世界，本次导入已作为新副本");
  }
  const newWorldId = world.id;

  // 时间线 ID 重映射
  const timelineIdMap = new Map<string, string>();
  for (const t of save.timelines) {
    const newId = t.id.startsWith(`${originalWorldId}:`)
      ? `${newWorldId}${t.id.slice(originalWorldId.length)}`
      : `${newWorldId}:${uuid()}`;
    timelineIdMap.set(t.id, newId);
  }
  const mapTimeline = (id: string): string => timelineIdMap.get(id) ?? `${newWorldId}:main`;

  // 事件 ID 重映射（避免重复导入时主键冲突）
  const eventIdMap = new Map<string, string>();
  const events: GameEvent[] = save.events.map((e) => {
    const id = uuid();
    eventIdMap.set(e.id, id);
    return { ...deepClone(e), id, timelineId: mapTimeline(e.timelineId) };
  });
  const remapEventIds = (ids: string[] | undefined): string[] =>
    (ids ?? []).map((id) => eventIdMap.get(id)).filter((x): x is string => !!x);

  const timelines: TimelineMeta[] = save.timelines.map((t) => ({
    ...deepClone(t),
    id: mapTimeline(t.id),
    worldId: newWorldId,
  }));
  const memories = save.memories.map((m) => ({
    ...deepClone(m),
    id: `mem_${uuid()}`,
    worldId: newWorldId,
    timelineId: mapTimeline(m.timelineId),
    sourceEventIds: remapEventIds(m.sourceEventIds),
  }));
  const summaries = save.summaries.map((s) => ({
    ...deepClone(s),
    id: uuid(),
    worldId: newWorldId,
    timelineId: mapTimeline(s.timelineId),
    sourceEventIds: remapEventIds(s.sourceEventIds),
  }));
  const snapshots = save.snapshots.map((s) => ({
    ...deepClone(s),
    id: `snap_${uuid()}`,
    worldId: newWorldId,
    timelineId: mapTimeline(s.timelineId),
  }));
  const narrativeHistory = save.narrativeHistory.map((n) => ({
    ...deepClone(n),
    id: uuid(),
    worldId: newWorldId,
    timelineId: mapTimeline(n.timelineId),
    eventIds: remapEventIds(n.eventIds),
  }));

  await worldsRepository.put(world);
  progress("world", 1, 1);
  await timelinesRepository.putMany(timelines);
  progress("timelines", timelines.length, timelines.length);

  const totalEvents = events.length;
  let writtenEvents = 0;
  await writeChunks(events, chunkSize, async (batch) => {
    await eventsRepository.putMany(batch);
    writtenEvents += batch.length;
    progress("events", writtenEvents, totalEvents);
  });
  await writeChunks(memories, chunkSize, async (batch) => memoriesRepository.putMany(batch));
  await writeChunks(summaries, chunkSize, async (batch) => summariesRepository.putMany(batch));
  await writeChunks(snapshots, chunkSize, async (batch) => snapshotsRepository.putMany(batch));
  await writeChunks(narrativeHistory, chunkSize, async (batch) => narrativeHistoryRepository.putMany(batch));

  // 插件数据：写回命名空间；缺少插件的数据保留并提示
  const pluginDataObj = (save.pluginData ?? {}) as Record<string, Record<string, unknown>>;
  const pluginRecords = [];
  for (const [pluginId, kv] of Object.entries(pluginDataObj)) {
    for (const [key, value] of Object.entries(kv ?? {})) {
      pluginRecords.push({ id: pluginDataId(pluginId, key), pluginId, key, value, updatedAt: Date.now() });
    }
  }
  await writeChunks(pluginRecords, chunkSize, async (batch) => pluginDataRepository.putMany(batch));
  const installedPlugins = new Set((await pluginInstancesRepository.getAll()).map((i) => i.id));
  for (const pluginId of Object.keys(pluginDataObj)) {
    if (!installedPlugins.has(pluginId)) {
      warnings.push(`缺少插件 ${pluginId}：其数据已保留，安装该插件后可恢复`);
    }
  }

  // 每个时间线的状态头（turnCount 由事件推导）
  const eventsByTimeline = new Map<string, GameEvent[]>();
  for (const event of events) {
    const bucket = eventsByTimeline.get(event.timelineId) ?? [];
    bucket.push(event);
    eventsByTimeline.set(event.timelineId, bucket);
  }
  const heads = timelines.map((t) => {
    const tlEvents = eventsByTimeline.get(t.id) ?? [];
    const lastSeq = tlEvents.reduce((max, e) => Math.max(max, e.seq), 0);
    const lastSnapshot = snapshots
      .filter((s) => s.timelineId === t.id && s.seq <= lastSeq)
      .sort((a, b) => b.seq - a.seq)[0];
    return {
      id: GameStatesRepository.headId(newWorldId, t.id),
      worldId: newWorldId,
      timelineId: t.id,
      turnCount: deriveTurnCount(tlEvents),
      lastEventSeq: lastSeq,
      worldTime: world.ruleset.time.startWorldTime,
      rulesetVersion: world.ruleset.version,
      memoryIndexVersion: 0,
      lastSnapshotId: lastSnapshot?.id,
      updatedAt: Date.now(),
    };
  });
  await gameStatesRepository.putMany(heads);

  const activeTimelineId = mapTimeline(save.activeTimelineId);
  const runtime = await GameRuntime.load(newWorldId, activeTimelineId);
  if (runtime) await persistState(runtime);

  await saveSlotsRepository.put({
    id: uuid(),
    worldId: newWorldId,
    timelineId: activeTimelineId,
    slotType: "manual",
    name: save.meta.slotName ?? `${world.name}（导入）`,
    turnCount: runtime?.getState().turnCount ?? 0,
    currentQuestIds: runtime ? [...runtime.getState().quests.values()].filter((q) => q.status === "active").map((q) => q.id) : [],
    lastPlayedAt: Date.now(),
    createdAt: Date.now(),
    integrity: "ok",
  });

  return { worldId: newWorldId, timelineId: activeTimelineId, renamed, warnings, preview: validation.preview };
}

/** 统一门面 */
export const saveService = {
  collectSaveFile,
  exportSaveJson,
  validateSaveJson: (json: string) => validateSaveFile(json),
  importSaveFile,
  createManualSnapshot: async (worldId: WorldId, timelineId: TimelineId) => {
    const runtime = await GameRuntime.load(worldId, timelineId);
    if (!runtime) throw new Error("时间线尚无可快照的状态");
    return createSnapshot(runtime, "manual");
  },
  rollback: (worldId: WorldId, timelineId: TimelineId, targetSeq: number): Promise<RollbackResult> =>
    rollbackTimeline(worldId, timelineId, targetSeq),
  branch: (worldId: WorldId, sourceTimelineId: TimelineId, fromSeq: number, options?: BranchOptions): Promise<TimelineMeta> =>
    createBranch(worldId, sourceTimelineId, fromSeq, options),
  checkIntegrity: (worldId: WorldId, timelineId: TimelineId): Promise<SaveDiagnostics> =>
    checkTimelineIntegrity(worldId, timelineId),
  /** 只读修复计划：供 UI 二次确认与备份（修复会不可逆删除尾部历史） */
  planRepair: (worldId: WorldId, timelineId: TimelineId): Promise<RepairPlan> => planRepair(worldId, timelineId),
  repair: (worldId: WorldId, timelineId: TimelineId): Promise<SaveDiagnostics> => repairTimeline(worldId, timelineId),
  listTimelines: (worldId: WorldId) => timelinesRepository.byWorld(worldId),
  listSnapshots: (timelineId: TimelineId) => snapshotsRepository.byTimeline(timelineId),
};

export { mainTimelineId };
