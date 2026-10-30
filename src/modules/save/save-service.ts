/**
 * 存档服务：全量 SaveFile 收集/导出、八步校验导入（分块写入）、
 * 手动快照、回档、分支、完整性诊断的统一门面。
 */

import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import { checksumOf } from "@/db/checksum";
import type { GameEvent } from "@/types/events";
import type {
  BranchOptions,
  ImportOptions,
  RollbackResult,
  SaveDiagnostics,
  SaveFile,
  SaveImportResult,
  Snapshot,
  SerializedGameState,
  TimelineMeta,
  WorldId,
  TimelineId,
} from "@/types/save";
import type { PluginDataRecord } from "@/types/plugin";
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
import { createEmptyState, deserializeState, serializeState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { computeSaveChecksum, validateSaveFile } from "./save-validator";
import { ENGINE_VERSION, SAVE_FORMAT_VERSION } from "./save-format";
import { createSnapshot } from "./snapshot-manager";
import { createBranch, deriveTurnCount, persistState, rollbackTimeline } from "./timeline-manager";
import { checkTimelineIntegrity, planRepair, repairTimeline, type RepairPlan } from "./integrity-service";
import { remapEventReferences, remapSnapshotState } from "./event-reference-remap";
import { PLUGIN_DATA_LIMITS, pluginDataSize } from "@/modules/plugin/storage-limits";
import { pluginManager } from "@/modules/plugin/plugin-manager";
import { sanitizePluginDataForExport, getPluginSaveRedactor } from "@/modules/plugin/plugin-migration";

/** 收集插件数据（按各插件 manifest.saveData 策略：included 导出 / excluded 丢弃 / redacted 脱敏清洗） */
async function collectPluginData(worldId: WorldId): Promise<Record<string, unknown>> {
  const instances = await pluginInstancesRepository.getAll();
  const policy = new Map(instances.map((i) => [i.id, i.manifest.saveData]));
  const records = await pluginDataRepository.byWorld(worldId);
  const out: Record<string, { dataSchemaVersion: number; values: Record<string, unknown> }> = Object.create(null);
  const byPlugin = new Map<string, typeof records>();
  for (const record of records) {
    const list = byPlugin.get(record.pluginId) ?? [];
    list.push(record);
    byPlugin.set(record.pluginId, list);
  }

  for (const [pluginId, pluginRecords] of byPlugin.entries()) {
    const policyValue = policy.get(pluginId) ?? "included";
    if (policyValue === "excluded") continue;

    const dataSchemaVersion = Math.max(...pluginRecords.map((r) => r.dataSchemaVersion ?? 1));
    const rawValues: Record<string, unknown> = Object.create(null);
    for (const r of pluginRecords) {
      rawValues[r.key] = r.value;
    }

    if (policyValue === "redacted") {
      const customRedactor = getPluginSaveRedactor(pluginId) ?? pluginManager.getSaveRedactor(pluginId);
      let sanitizedValues: Record<string, unknown>;
      if (customRedactor) {
        sanitizedValues = await customRedactor(rawValues, { worldId, pluginId });
      } else {
        sanitizedValues = sanitizePluginDataForExport(rawValues);
      }
      if (sanitizedValues && Object.keys(sanitizedValues).length > 0) {
        out[pluginId] = {
          dataSchemaVersion,
          values: sanitizedValues,
        };
      }
    } else {
      out[pluginId] = {
        dataSchemaVersion,
        values: rawValues,
      };
    }
  }
  // Do not silently produce an export that our importer would reject, including
  // pre-existing data created before write limits were enforced.
  collectPluginRecords(out, worldId);
  return out;
}

/** 收集世界/时间线的全量存档内容（不含 API 密钥；插件数据按策略处理） */
export async function collectSaveFile(worldId: WorldId, timelineId: TimelineId): Promise<SaveFile> {
  const world = await worldsRepository.get(worldId);
  if (!world) throw new Error(`世界不存在：${worldId}`);
  const timelines = await timelinesRepository.byWorld(worldId);
  if (!timelines.some((timeline) => timeline.id === timelineId)) throw new Error(`时间线不存在：${timelineId}`);
  const records = await Promise.all(timelines.map(async (timeline) => ({
    events: await eventsRepository.byTimeline(timeline.id),
    memories: await memoriesRepository.byTimeline(timeline.id),
    summaries: await summariesRepository.byTimeline(timeline.id),
    snapshots: await snapshotsRepository.byTimeline(timeline.id),
    narrativeHistory: await narrativeHistoryRepository.byTimeline(timeline.id),
  })));
  const events = records.flatMap((record) => record.events.sort((a, b) => a.seq - b.seq));
  const memories = records.flatMap((record) => record.memories);
  const summaries = records.flatMap((record) => record.summaries);
  const snapshots = records.flatMap((record) => record.snapshots);
  const narrativeHistory = records.flatMap((record) => record.narrativeHistory);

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
    meta: { engineVersion: ENGINE_VERSION, turnCount: gameState.turnCount, allTimelinesIncluded: true },
    world: deepClone(world),
    timelines: timelines.map((t) => deepClone(t)),
    activeTimelineId: timelineId,
    events: events.map((e) => deepClone(e)),
    memories: memories.map((m) => deepClone(m)),
    summaries: summaries.map((s) => deepClone(s)),
    snapshots: snapshots.map((s) => deepClone(s)),
    narrativeHistory: narrativeHistory.map((n) => deepClone(n)),
    gameState,
    pluginData: await collectPluginData(worldId),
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

/** 导入写入的已落库主键（失败时按此清单回滚，P1-2） */
interface WrittenRecords {
  worlds: string[];
  timelines: string[];
  events: string[];
  memories: string[];
  summaries: string[];
  snapshots: string[];
  narrative: string[];
  pluginData: string[];
  overwrittenPluginData: PluginDataRecord[];
  heads: string[];
  slots: string[];
}

function emptyWritten(): WrittenRecords {
  return { worlds: [], timelines: [], events: [], memories: [], summaries: [], snapshots: [], narrative: [], pluginData: [], overwrittenPluginData: [], heads: [], slots: [] };
}

/** 导入失败回滚：按清单删除本次会话写入的记录（倒序：先叶子后主体） */
async function rollbackWritten(written: WrittenRecords): Promise<void> {
  try {
    await eventsRepository.deleteMany(written.events);
    await memoriesRepository.deleteMany(written.memories);
    await summariesRepository.deleteMany(written.summaries);
    await snapshotsRepository.deleteMany(written.snapshots);
    await narrativeHistoryRepository.deleteMany(written.narrative);
    await pluginDataRepository.deleteMany(written.pluginData);
    if (written.overwrittenPluginData.length > 0) {
      await pluginDataRepository.putMany(written.overwrittenPluginData);
    }
    await gameStatesRepository.deleteMany(written.heads);
    await saveSlotsRepository.deleteMany(written.slots);
    await timelinesRepository.deleteMany(written.timelines);
    await worldsRepository.deleteMany(written.worlds);
  } catch (error) {
    console.error("[worldloom] 导入回滚未完成，可能残留部分数据：", error);
  }
}

/** 插件数据导入限额（P2-12）：防跨插件覆盖、巨量写入撑爆 IndexedDB */
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** 校验并展开插件的命名空间数据（键为主键拼接片段，非法即抛错，导入整体回滚） */
function collectPluginRecords(
  pluginDataObj: Record<string, Record<string, unknown>>,
  worldId: WorldId,
): Array<{ id: string; pluginId: string; key: string; value: unknown; updatedAt: number }> {
  const pluginIds = Object.keys(pluginDataObj);
  if (pluginIds.length > PLUGIN_DATA_LIMITS.maxPlugins) {
    throw new Error(`插件数据包含 ${pluginIds.length} 个插件命名空间，超过上限 ${PLUGIN_DATA_LIMITS.maxPlugins}`);
  }
  const records = [];
  let totalKeys = 0;
  let totalBytes = 0;
  for (const pluginId of pluginIds) {
    if (!PLUGIN_ID_RE.test(pluginId)) {
      throw new Error(`插件数据包含非法的插件标识：${pluginId}（仅允许字母数字与 . _ -，最长 64）`);
    }
    const rawKv = pluginDataObj[pluginId];
    if (rawKv !== undefined && rawKv !== null && (typeof rawKv !== "object" || Array.isArray(rawKv))) {
      throw new Error(`插件 ${pluginId} 的数据格式非法（应为键值对象）`);
    }
    const namespace = (rawKv ?? {}) as Record<string, unknown>;
    const version = Number(namespace.dataSchemaVersion ?? 1);
    const kv = (namespace.values && typeof namespace.values === "object" && !Array.isArray(namespace.values)
      ? namespace.values
      : namespace) as Record<string, unknown>;
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`插件 ${pluginId} 的数据版本非法`);
    }
    const keys = Object.keys(kv);
    if (keys.length > PLUGIN_DATA_LIMITS.maxKeysPerPlugin) {
      throw new Error(`插件 ${pluginId} 的数据条目 ${keys.length} 个，超过单插件上限 ${PLUGIN_DATA_LIMITS.maxKeysPerPlugin}`);
    }
    totalKeys += keys.length;
    for (const key of keys) {
      // 新的主键为 JSON 编码的元组，键中包含冒号不会导致命名空间碰撞。
      if (!key || key.length > PLUGIN_DATA_LIMITS.maxKeyLength) {
        throw new Error(`插件 ${pluginId} 的键非法：${key || "(空)"}（不允许空或超过 ${PLUGIN_DATA_LIMITS.maxKeyLength} 字符）`);
      }
      const bytes = pluginDataSize(kv[key]);
      if (bytes > PLUGIN_DATA_LIMITS.maxValueBytes) {
        throw new Error(`插件 ${pluginId} 的键 ${key} 数据过大（${bytes} 字节 > ${PLUGIN_DATA_LIMITS.maxValueBytes}）`);
      }
      totalBytes += bytes;
      if (totalBytes > PLUGIN_DATA_LIMITS.maxTotalBytes) {
        throw new Error(`插件数据总量超过上限 ${PLUGIN_DATA_LIMITS.maxTotalBytes} 字节`);
      }
      records.push({
        id: pluginDataId(worldId, pluginId, key),
        pluginId,
        key,
        worldId,
        dataSchemaVersion: version,
        value: kv[key],
        updatedAt: Date.now(),
      });
    }
  }
  if (totalKeys > PLUGIN_DATA_LIMITS.maxTotalKeys) {
    throw new Error(`插件数据总条目 ${totalKeys} 个，超过上限 ${PLUGIN_DATA_LIMITS.maxTotalKeys}`);
  }
  return records;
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
  // Older exports included metadata for every timeline but data only for the
  // selected timeline. Do not create misleading empty timelines from them.
  const populatedTimelines = new Set([
    ...save.events, ...save.memories, ...save.summaries, ...save.snapshots, ...save.narrativeHistory,
  ].map((record) => record.timelineId));
  const sourceTimelines = save.meta?.allTimelinesIncluded === true
    ? save.timelines
    : save.timelines.filter((timeline) => timeline.id === save.activeTimelineId || populatedTimelines.has(timeline.id));
  const omittedTimelines = save.timelines.length - sourceTimelines.length;
  if (omittedTimelines > 0) warnings.push(`旧版存档未包含 ${omittedTimelines} 条其他时间线的数据，已跳过其空元数据`);
  const timelineIdMap = new Map<string, string>();
  for (const t of sourceTimelines) {
    const newId = t.id.startsWith(`${originalWorldId}:`)
      ? `${newWorldId}${t.id.slice(originalWorldId.length)}`
      : `${newWorldId}:${uuid()}`;
    timelineIdMap.set(t.id, newId);
  }
  const mapTimeline = (id: string): string => timelineIdMap.get(id) ?? `${newWorldId}:main`;

  // 事件 ID 重映射（避免重复导入时主键冲突）
  const eventIdMap = new Map<string, string>(save.events.map((event) => [event.id, uuid()]));
  const events: GameEvent[] = save.events.map((event) => remapEventReferences(event, newWorldId, mapTimeline(event.timelineId), eventIdMap));
  const remapEventIds = (ids: string[] | undefined): string[] =>
    (ids ?? []).map((id) => eventIdMap.get(id)).filter((x): x is string => !!x);

  const timelines: TimelineMeta[] = sourceTimelines.map((t) => ({
    ...deepClone(t),
    id: mapTimeline(t.id),
    worldId: newWorldId,
    parentTimelineId: t.parentTimelineId ? timelineIdMap.get(t.parentTimelineId) : undefined,
  }));
  const memoryIdMap = new Map(save.memories.map((memory) => [memory.id, `mem_${uuid()}`]));
  const memories = save.memories.map((m) => ({
    ...deepClone(m),
    id: memoryIdMap.get(m.id)!,
    worldId: newWorldId,
    timelineId: mapTimeline(m.timelineId),
    sourceEventIds: remapEventIds(m.sourceEventIds),
    supersededBy: m.supersededBy ? memoryIdMap.get(m.supersededBy) : undefined,
  }));
  const summaries = save.summaries.map((s) => ({
    ...deepClone(s),
    id: uuid(),
    worldId: newWorldId,
    timelineId: mapTimeline(s.timelineId),
    sourceEventIds: remapEventIds(s.sourceEventIds),
  }));
  const remappedSnapshots = await Promise.all(save.snapshots.map(async (snapshot): Promise<Snapshot | undefined> => {
    try {
      if (await checksumOf(snapshot.state) !== snapshot.checksum) return undefined;
      const timelineId = mapTimeline(snapshot.timelineId);
      const state = remapSnapshotState(snapshot.state, newWorldId, timelineId, eventIdMap);
      // 与运行时加载使用同一结构检查，不能把摘要正确但无法恢复的快照重新签名。
      deserializeState(state, world, timelineId);
      return { ...deepClone(snapshot), id: `snap_${uuid()}`, worldId: newWorldId, timelineId, state, checksum: await checksumOf(state) };
    } catch {
      return undefined;
    }
  }));
  const snapshots = remappedSnapshots.filter((snapshot): snapshot is Snapshot => snapshot !== undefined);
  const skippedSnapshots = remappedSnapshots.length - snapshots.length;
  if (skippedSnapshots > 0) warnings.push(`已跳过 ${skippedSnapshots} 个损坏的历史快照，将从有效快照或事件日志恢复`);
  const narrativeHistory = save.narrativeHistory.map((n) => ({
    ...deepClone(n),
    id: uuid(),
    worldId: newWorldId,
    timelineId: mapTimeline(n.timelineId),
    eventIds: remapEventIds(n.eventIds),
  }));

  // 插件数据先校验（P2-12）：非法标识 / 键碰撞 / 超限 → 抛错，此时尚未写入任何内容
  const pluginDataObj = (save.pluginData ?? {}) as Record<string, Record<string, unknown>>;
  const pluginRecords = collectPluginRecords(pluginDataObj, newWorldId);
  // pluginData 仍为旧版全局命名空间时，导入可能覆盖现有键。记录原值，
  // 失败回滚时恢复它们，而不是把导入前的数据删掉。
  const overwrittenPluginData: PluginDataRecord[] = [];
  for (const record of pluginRecords) {
    const existing = await pluginDataRepository.get(record.id);
    if (existing) overwrittenPluginData.push(existing);
  }
  const overwrittenIds = new Set(overwrittenPluginData.map((record) => record.id));

  const written = emptyWritten();
  try {
    await worldsRepository.put(world);
    written.worlds.push(world.id);
    progress("world", 1, 1);
    await timelinesRepository.putMany(timelines);
    written.timelines.push(...timelines.map((t) => t.id));
    progress("timelines", timelines.length, timelines.length);

    const totalEvents = events.length;
    let writtenEvents = 0;
    await writeChunks(events, chunkSize, async (batch) => {
      await eventsRepository.putMany(batch);
      written.events.push(...batch.map((e) => e.id));
      writtenEvents += batch.length;
      progress("events", writtenEvents, totalEvents);
    });
    await writeChunks(memories, chunkSize, async (batch) => {
      await memoriesRepository.putMany(batch);
      written.memories.push(...batch.map((m) => m.id));
    });
    await writeChunks(summaries, chunkSize, async (batch) => {
      await summariesRepository.putMany(batch);
      written.summaries.push(...batch.map((s) => s.id));
    });
    await writeChunks(snapshots, chunkSize, async (batch) => {
      await snapshotsRepository.putMany(batch);
      written.snapshots.push(...batch.map((s) => s.id));
    });
    await writeChunks(narrativeHistory, chunkSize, async (batch) => {
      await narrativeHistoryRepository.putMany(batch);
      written.narrative.push(...batch.map((n) => n.id));
    });

    // 插件数据：写回命名空间；缺少插件的数据保留并提示
    await writeChunks(pluginRecords, chunkSize, async (batch) => {
      await pluginDataRepository.putMany(batch);
      written.pluginData.push(...batch.map((r) => r.id).filter((id) => !overwrittenIds.has(id)));
      written.overwrittenPluginData = overwrittenPluginData;
    });
  } catch (error) {
    await rollbackWritten(written);
    throw new Error(`导入失败，已回滚本次写入：${(error as Error).message}`);
  }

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
  const activeTimelineId = mapTimeline(save.activeTimelineId);
  const slot = {
    id: uuid(),
    worldId: newWorldId,
    timelineId: activeTimelineId,
    slotType: "manual" as const,
    name: save.meta.slotName ?? `${world.name}（导入）`,
    turnCount: 0,
    currentQuestIds: [] as string[],
    lastPlayedAt: Date.now(),
    createdAt: Date.now(),
    integrity: "ok" as const,
  };

  try {
    await gameStatesRepository.putMany(heads);
    written.heads.push(...heads.map((h) => h.id));

    const runtime = await GameRuntime.load(newWorldId, activeTimelineId);
    if (runtime) await persistState(runtime);

    slot.turnCount = runtime?.getState().turnCount ?? 0;
    slot.currentQuestIds = runtime
      ? [...runtime.getState().quests.values()].filter((q) => q.status === "active").map((q) => q.id)
      : [];
    await saveSlotsRepository.put(slot);
    written.slots.push(slot.id);
  } catch (error) {
    // 收尾失败同样回滚：否则会留下「有事件、无状态头」的合法前缀存档（静默丢尾部）
    await rollbackWritten(written);
    throw new Error(`导入失败，已回滚本次写入：${(error as Error).message}`);
  }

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
