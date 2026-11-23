/**
 * 存档服务：全量 SaveFile 收集/导出、校验与原子导入、
 * 手动快照、回档、分支、完整性诊断的统一门面。
 */

import { uuid } from "@/db/uuid";
import { ENTITY_CACHE_STORES, ENTITY_CACHE_VERSION } from "@/db/entity-cache-key";
import { addEntityCache } from "@/modules/engine/entity-cache";
import type { GameState } from "@/modules/engine/game-state";
import { deepClone } from "@/db/clone";
import { checksumOf, inferChecksumAlgorithm } from "@/db/checksum";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import type { GameEvent } from "@/types/events";
import type {
  BranchOptions,
  GameStateHead,
  ImportOptions,
  NarrativeEntry,
  RepairOptions,
  RollbackResult,
  SaveDiagnostics,
  SaveFile,
  SaveImportResult,
  Snapshot,
  TimelineMeta,
  WorldId,
  TimelineId,
} from "@/types/save";
import type { MemoryRecord, SummaryRecord } from "@/types/memory";
import type { WorldDefinition } from "@/types/world";
import type { PluginDataRecord, PluginInstance } from "@/types/plugin";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { normalizeWorldDefinition } from "@/modules/world/world-serializer";
import { timelinesRepository, mainTimelineId } from "@/db/repositories/timelines-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { pluginDataId } from "@/db/repositories/plugin-data-repository";
import { GameStatesRepository } from "@/db/repositories/game-states-repository";
import { serializeState } from "@/modules/engine/game-state";
import { restoreSnapshotState, restoreTimelineState, snapshotMatchesEvent } from "@/modules/engine/timeline-recovery";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { computeSaveChecksum, validateSaveFile } from "./save-validator";
import { ENGINE_VERSION, SAVE_FORMAT_VERSION } from "./save-format";
import { createSnapshot } from "./snapshot-manager";
import { createBranch, rollbackTimeline } from "./timeline-manager";
import { checkTimelineIntegrity, planRepair, repairTimeline, type RepairPlan } from "./integrity-service";
import { remapEventReferences, remapSnapshotState } from "./event-reference-remap";
import { PLUGIN_DATA_LIMITS, pluginDataSize } from "@/modules/plugin/storage-limits";
import { pluginManager } from "@/modules/plugin/plugin-manager";
import { sanitizePluginDataForExport, getPluginSaveRedactor } from "@/modules/plugin/plugin-migration";

/** 收集插件数据（按各插件 manifest.saveData 策略：included 导出 / excluded 丢弃 / redacted 脱敏清洗） */
async function buildPluginData(
  worldId: WorldId,
  instances: PluginInstance[],
  records: PluginDataRecord[],
): Promise<Record<string, unknown>> {
  const policy = new Map(instances.map((i) => [i.id, i.manifest.saveData]));
  const out: Record<string, { dataSchemaVersion: number; values: Record<string, unknown> }> = Object.create(null);
  const byPlugin = new Map<string, PluginDataRecord[]>();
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
        // 插件自定义脱敏器是异步的，只能在事务外执行（事务内 await 会提前提交）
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

/** 导出需要读取的全部仓库（单一 readonly 事务的覆盖范围） */
const EXPORT_STORES: StoreName[] = [
  "worlds",
  "timelines",
  "events",
  "memories",
  "summaries",
  "snapshots",
  "narrativeHistory",
  "gameStates",
  "plugins",
  "pluginData",
];

/** 单一事务内收集到的导出数据（尚未做任何内存重建） */
interface ExportCollection {
  world: WorldDefinition | undefined;
  timelines: TimelineMeta[];
  events: GameEvent[];
  memories: MemoryRecord[];
  summaries: SummaryRecord[];
  snapshots: Snapshot[];
  narrativeHistory: NarrativeEntry[];
  /** 状态头，key = timelineId */
  heads: Map<TimelineId, GameStateHead>;
  pluginInstances: PluginInstance[];
  pluginRecords: PluginDataRecord[];
}

/**
 * 事务内批量只读收集器（P0-1）。
 *
 * IndexedDB 事务在「没有待处理请求且控制权交回事件循环」时自动提交，
 * 因此所有请求必须同步发起——或在某个请求的 `onsuccess` 里同步发起。
 * 这里用一个待处理计数器把「全部完成」的时机收敛到一次 resolve；
 * sink 里追加的请求先增加计数，所以不会因为中间轮次而归零。
 */
class TransactionReader {
  private pending = 0;
  private failed = false;

  constructor(
    private readonly finish: () => void,
    private readonly fail: (error: unknown) => void,
  ) {}

  read<T>(request: IDBRequest<T>, sink: (value: T) => void): void {
    if (this.failed) return;
    this.pending += 1;
    request.onerror = () => this.rejectWith(request.error);
    request.onsuccess = () => {
      if (this.failed) return;
      try {
        sink(request.result);
      } catch (error) {
        this.rejectWith(error);
        return;
      }
      this.pending -= 1;
      if (this.pending === 0) this.finish();
    };
  }

  private rejectWith(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.fail(error ?? new Error("导出读取失败"));
  }
}

/** 与各仓库 `byTimeline` 同口径的索引区间（导出必须读到同样的数据集） */
function timelineSeqRange(timelineId: TimelineId): IDBKeyRange {
  return IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]);
}

function memoryRange(timelineId: TimelineId): IDBKeyRange {
  return IDBKeyRange.bound([timelineId, ""], [timelineId, "\uffff"]);
}

/**
 * 在**单一 readonly 事务**内收集导出所需的全部数据。
 *
 * 修前按仓库逐个开事务（世界 / 时间线 / 每条时间线的事件、记忆、摘要、快照、叙事 /
 * 状态头 / 插件实例 / 插件数据 = 数十个独立事务），再对这个拼装结果签 checksum。
 * 任一事务之间发生并发写入（另一个标签页提交回合），导出的存档就会认证一个
 * 「现实中从未存在过」的混合快照。
 */
function collectExportData(worldId: WorldId): Promise<ExportCollection> {
  return runInTransaction(EXPORT_STORES, "readonly", (tx) =>
    new Promise<ExportCollection>((resolve, reject) => {
      const collected: ExportCollection = {
        world: undefined,
        timelines: [],
        events: [],
        memories: [],
        summaries: [],
        snapshots: [],
        narrativeHistory: [],
        heads: new Map(),
        pluginInstances: [],
        pluginRecords: [],
      };
      const reader = new TransactionReader(() => resolve(collected), reject);

      reader.read(tx.objectStore("worlds").get(worldId) as IDBRequest<WorldDefinition | undefined>, (world) => {
        // worldsRepository.get 会做归一化，事务内读必须手动补上，否则导出结构与旧版不一致
        collected.world = world ? normalizeWorldDefinition(world) : undefined;
      });
      reader.read(tx.objectStore("plugins").getAll() as IDBRequest<PluginInstance[]>, (instances) => {
        collected.pluginInstances = instances;
      });
      reader.read(
        tx.objectStore("pluginData").index("worldId").getAll(worldId) as IDBRequest<PluginDataRecord[]>,
        (records) => {
          collected.pluginRecords = records;
        },
      );
      // 每条时间线的请求依赖时间线清单，在拿到清单的同一轮里同步发起
      reader.read(tx.objectStore("timelines").getAll() as IDBRequest<TimelineMeta[]>, (all) => {
        collected.timelines = all.filter((timeline) => timeline.worldId === worldId);
        const eventStore = tx.objectStore("events").index("timelineId_seq");
        const memoryStore = tx.objectStore("memories").index("timelineId_status");
        const summaryStore = tx.objectStore("summaries").index("timelineId_fromSeq");
        const snapshotStore = tx.objectStore("snapshots").index("timelineId_seq");
        const narrativeStore = tx.objectStore("narrativeHistory").index("timelineId_seq");
        const headStore = tx.objectStore("gameStates");
        for (const timeline of collected.timelines) {
          const id = timeline.id;
          reader.read(eventStore.getAll(timelineSeqRange(id)) as IDBRequest<GameEvent[]>, (events) => {
            collected.events.push(...events.sort((a, b) => a.seq - b.seq));
          });
          reader.read(memoryStore.getAll(memoryRange(id)) as IDBRequest<MemoryRecord[]>, (memories) => {
            collected.memories.push(...memories);
          });
          reader.read(summaryStore.getAll(timelineSeqRange(id)) as IDBRequest<SummaryRecord[]>, (summaries) => {
            collected.summaries.push(...summaries);
          });
          reader.read(snapshotStore.getAll(timelineSeqRange(id)) as IDBRequest<Snapshot[]>, (snapshots) => {
            collected.snapshots.push(...snapshots);
          });
          reader.read(narrativeStore.getAll(timelineSeqRange(id)) as IDBRequest<NarrativeEntry[]>, (entries) => {
            collected.narrativeHistory.push(...entries);
          });
          reader.read(
            headStore.get(GameStatesRepository.headId(worldId, id)) as IDBRequest<GameStateHead | undefined>,
            (head) => {
              if (head) collected.heads.set(id, head);
            },
          );
        }
      });
    }),
  );
}

/** 收集世界/时间线的全量存档内容（不含 API 密钥；插件数据按策略处理） */
export async function collectSaveFile(worldId: WorldId, timelineId: TimelineId): Promise<SaveFile> {
  const collected = await collectExportData(worldId);
  const world = collected.world;
  if (!world) throw new Error(`世界不存在：${worldId}`);
  const timelines = collected.timelines;
  const activeTimeline = timelines.find((timeline) => timeline.id === timelineId);
  if (!activeTimeline) throw new Error(`时间线不存在：${timelineId}`);

  const events = collected.events;
  const memories = collected.memories;
  const summaries = collected.summaries;
  const snapshots = collected.snapshots;
  const narrativeHistory = collected.narrativeHistory.sort((a, b) => a.seq - b.seq);

  // 事务已提交，下面都是纯内存/异步计算（摘要、插件异步脱敏）
  const timelineEvents = events.filter((event) => event.timelineId === timelineId);
  const timelineSnapshots = snapshots.filter((snapshot) => snapshot.timelineId === timelineId);
  const { state } = await restoreTimelineState({
    world,
    timelineId,
    mode: activeTimeline.mode,
    events: timelineEvents,
    snapshots: timelineSnapshots,
    head: collected.heads.get(timelineId),
  });
  const gameState = serializeState(state);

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
    pluginData: await buildPluginData(worldId, collected.pluginInstances, collected.pluginRecords),
  } as Omit<SaveFile, "checksum">;

  const save: SaveFile = { ...withoutChecksum, checksum: await computeSaveChecksum({ ...withoutChecksum, checksum: "" }) };
  return save;
}

/** 导出为 JSON 字符串（pretty） */
export async function exportSaveJson(worldId: WorldId, timelineId: TimelineId): Promise<string> {
  const save = await collectSaveFile(worldId, timelineId);
  return JSON.stringify(save, null, 2);
}

/** 插件数据导入限额（P2-12）：防跨插件覆盖、巨量写入撑爆 IndexedDB */
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

/** 校验并展开插件的命名空间数据（键为主键拼接片段，非法即抛错，导入整体回滚） */
function collectPluginRecords(
  pluginDataObj: Record<string, Record<string, unknown>>,
  worldId: WorldId,
): PluginDataRecord[] {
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

const IMPORT_STORES: StoreName[] = [
  ...ENTITY_CACHE_STORES,
  "worlds", "timelines", "events", "memories", "summaries", "snapshots",
  "narrativeHistory", "plugins", "pluginData", "gameStates", "saveSlots",
];

/** 准备和重放数据后，在同一个事务内发布世界及全部时间线。 */
export async function importSaveFile(input: string | unknown, options: ImportOptions = {}): Promise<SaveImportResult> {
  const { validation, save } = await validateSaveFile(input);
  if (!validation.ok || !save) throw new Error(`存档校验失败：${validation.errors.join("；")}`);
  const chunkSize = options.chunkSize ?? 500;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) throw new Error("导入分块大小必须是正整数");
  const progress = options.onProgress ?? (() => {});
  const warnings = [...validation.warnings];
  const originalWorldId = save.world.id;

  // A v0–v3 file may list timelines whose history it did not export.
  const populatedTimelines = new Set([
    ...save.events, ...save.memories, ...save.summaries, ...save.snapshots, ...save.narrativeHistory,
  ].map((record) => record.timelineId));
  const sourceTimelines = save.meta?.allTimelinesIncluded === true
    ? save.timelines
    : save.timelines.filter((timeline) => timeline.id === save.activeTimelineId || populatedTimelines.has(timeline.id));
  const omittedTimelines = save.timelines.length - sourceTimelines.length;
  if (omittedTimelines > 0) warnings.push(`旧版存档未包含 ${omittedTimelines} 条其他时间线的数据，已跳过其空元数据`);

  const sourceTimelineIds = new Set(sourceTimelines.map((timeline) => timeline.id));
  const sourceEventsByTimeline = new Map<string, Map<number, GameEvent>>();
  for (const event of save.events) {
    const timelineEvents = sourceEventsByTimeline.get(event.timelineId) ?? new Map();
    timelineEvents.set(event.seq, event);
    sourceEventsByTimeline.set(event.timelineId, timelineEvents);
  }
  const sourceSnapshots: Array<{ snapshot: Snapshot; sourceEvent?: GameEvent }> = [];
  for (const snapshot of save.snapshots) {
    const sourceEvent = sourceEventsByTimeline.get(snapshot.timelineId)?.get(snapshot.seq);
    if (!sourceTimelineIds.has(snapshot.timelineId) || (snapshot.seq !== 0 && !sourceEvent)) continue;
    if (!snapshotMatchesEvent(snapshot, sourceEvent)) continue;
    if (await restoreSnapshotState(snapshot, save.world, snapshot.timelineId)) {
      sourceSnapshots.push({ snapshot, sourceEvent });
    }
  }
  const skippedSnapshots = save.snapshots.length - sourceSnapshots.length;
  if (skippedSnapshots > 0) {
    warnings.push(`已跳过 ${skippedSnapshots} 个损坏的历史快照（或无法验证摘要），将从有效快照或事件日志恢复`);
  }

  const pluginData = (save.pluginData ?? {}) as Record<string, Record<string, unknown>>;
  let world = normalizeWorldDefinition(deepClone(save.world));
  let renamed = Boolean(await worldsRepository.get(world.id));
  // The readonly preflight avoids building an unused candidate in the usual
  // duplicate case. Only the check inside the publishing transaction is authoritative.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (renamed) world = { ...world, id: uuid(), name: `${save.world.name}（导入副本）`, updatedAt: Date.now() };
    const result = await publishImportedWorld(world, chunkSize, progress, {
      save, sourceTimelines, sourceSnapshots, pluginData,
    });
    if (result) {
      if (renamed) warnings.push("已存在同 ID 世界，本次导入已作为新副本");
      for (const id of result.missingPlugins) warnings.push(`缺少插件 ${id}：其数据已保留，安装该插件后可恢复`);
      return { worldId: world.id, timelineId: result.activeTimelineId, renamed, warnings, preview: validation.preview };
    }
    renamed = true;
  }
  throw new Error(`导入失败，无法分配存档世界标识：${originalWorldId}`);
}

async function publishImportedWorld(
  world: WorldDefinition,
  chunkSize: number,
  progress: NonNullable<ImportOptions["onProgress"]>,
  input: {
    save: SaveFile;
    sourceTimelines: TimelineMeta[];
    sourceSnapshots: Array<{ snapshot: Snapshot; sourceEvent?: GameEvent }>;
    pluginData: Record<string, Record<string, unknown>>;
  },
): Promise<{ activeTimelineId: TimelineId; missingPlugins: string[] } | undefined> {
  const { save, sourceTimelines, sourceSnapshots, pluginData } = input;
  const worldId = world.id;
  const originalWorldId = save.world.id;
  const timelineIds = new Map(sourceTimelines.map((timeline) => [
    timeline.id,
    timeline.id.startsWith(`${originalWorldId}:`)
      ? `${worldId}${timeline.id.slice(originalWorldId.length)}`
      : `${worldId}:${uuid()}`,
  ]));
  const timelines = sourceTimelines.map((timeline): TimelineMeta => ({
    ...deepClone(timeline),
    id: timelineIds.get(timeline.id)!,
    worldId,
    parentTimelineId: timeline.parentTimelineId ? timelineIds.get(timeline.parentTimelineId) : undefined,
  }));
  const activeTimelineId = timelineIds.get(save.activeTimelineId)!;
  const eventIds = new Map(save.events.map((event) => [event.id, uuid()]));
  const remapEventIds = (ids: string[] | undefined): string[] => (ids ?? []).flatMap((id) => eventIds.get(id) ?? []);
  const events = save.events.map((event) => remapEventReferences(event, worldId, timelineIds.get(event.timelineId)!, eventIds));
  const memoryIds = new Map(save.memories.map((memory) => [memory.id, `mem_${uuid()}`]));
  const memories = save.memories.map((memory) => ({
    ...deepClone(memory),
    id: memoryIds.get(memory.id)!,
    worldId,
    timelineId: timelineIds.get(memory.timelineId) ?? mainTimelineId(worldId),
    sourceEventIds: remapEventIds(memory.sourceEventIds),
    supersededBy: memory.supersededBy ? memoryIds.get(memory.supersededBy) : undefined,
  }));
  const summaries = save.summaries.map((summary) => ({
    ...deepClone(summary),
    id: uuid(),
    worldId,
    timelineId: timelineIds.get(summary.timelineId) ?? mainTimelineId(worldId),
    sourceEventIds: remapEventIds(summary.sourceEventIds),
  }));
  const narrative = save.narrativeHistory.map((entry) => ({
    ...deepClone(entry),
    id: uuid(),
    worldId,
    timelineId: timelineIds.get(entry.timelineId) ?? mainTimelineId(worldId),
    eventIds: remapEventIds(entry.eventIds),
  }));
  const snapshots: Snapshot[] = [];
  for (const { snapshot, sourceEvent } of sourceSnapshots) {
    const timelineId = timelineIds.get(snapshot.timelineId)!;
    const state = remapSnapshotState(snapshot.state, worldId, timelineId, eventIds);
    const checksum = await checksumOf(state);
    snapshots.push({
      ...snapshot,
      id: `snap_${uuid()}`, worldId, timelineId, state, checksum,
      checksumAlg: inferChecksumAlgorithm(checksum),
      sourceEventId: sourceEvent ? eventIds.get(sourceEvent.id) : undefined,
    });
  }

  const pluginRecords = collectPluginRecords(pluginData, worldId);
  const heads: GameStateHead[] = [];
  const entityStates: GameState[] = [];
  const now = Date.now();
  const slot = {
    id: uuid(), worldId, timelineId: activeTimelineId,
    slotType: "manual" as const,
    name: save.meta.slotName ?? `${world.name}（导入）`,
    turnCount: 0,
    currentQuestIds: [] as string[],
    lastPlayedAt: now, createdAt: now,
    integrity: "ok" as const,
  };
  const eventsByTimeline = new Map<string, GameEvent[]>();
  for (const event of events) {
    const timelineEvents = eventsByTimeline.get(event.timelineId) ?? [];
    timelineEvents.push(event);
    eventsByTimeline.set(event.timelineId, timelineEvents);
  }
  for (const timeline of timelines) {
    const { state, snapshot } = await restoreTimelineState({
      world,
      timelineId: timeline.id,
      mode: timeline.mode,
      events: eventsByTimeline.get(timeline.id) ?? [],
      snapshots: snapshots.filter((record) => record.timelineId === timeline.id),
    });
    entityStates.push(state);
    heads.push({
      id: GameStatesRepository.headId(worldId, timeline.id),
      worldId,
      timelineId: timeline.id,
      lastEventSeq: state.lastEventSeq,
      lastSnapshotId: snapshot?.id,
      turnCount: state.turnCount,
      worldTime: state.worldTime,
      rulesetVersion: state.rulesetVersion,
      memoryIndexVersion: 0,
      entityCacheVersion: ENTITY_CACHE_VERSION,
      revision: uuid(),
      updatedAt: now,
    });
    if (timeline.id === activeTimelineId) {
      slot.turnCount = state.turnCount;
      slot.currentQuestIds = [...state.quests.values()].filter((quest) => quest.status === "active").map((quest) => quest.id);
    }
  }

  try {
    return await runInTransaction(IMPORT_STORES, "readwrite", async (tx) => {
      const worldStore = tx.objectStore("worlds");
      if (await requestToPromise(worldStore.getKey(worldId)) !== undefined) return undefined;
      const installedIds = new Set(await requestToPromise(tx.objectStore("plugins").getAllKeys()));
      const missingPlugins = Object.keys(pluginData).filter((id) => !installedIds.has(id));

      await requestToPromise(worldStore.add(world));
      progress("world", 1, 1);
      await Promise.all(timelines.map((timeline) => requestToPromise(tx.objectStore("timelines").add(timeline))));
      progress("timelines", timelines.length, timelines.length);

      for (let offset = 0; offset < events.length; offset += chunkSize) {
        const batch = events.slice(offset, offset + chunkSize);
        await Promise.all(batch.map((event) => requestToPromise(tx.objectStore("events").add(event))));
        progress("events", offset + batch.length, events.length);
      }
      for (const [storeName, records] of [
        ["memories", memories], ["summaries", summaries], ["snapshots", snapshots], ["narrativeHistory", narrative],
        ["pluginData", pluginRecords], ["gameStates", heads], ["saveSlots", [slot]],
      ] as const) {
        const store = tx.objectStore(storeName);
        for (const record of records) store.add(record);
      }
      for (const state of entityStates) addEntityCache(tx, state);
      return { activeTimelineId, missingPlugins };
    });
  } catch (error) {
    throw new Error(`导入失败，已回滚本次写入：${(error as Error).message}`, { cause: error });
  }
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
  repair: (worldId: WorldId, timelineId: TimelineId, options?: RepairOptions): Promise<SaveDiagnostics> =>
    repairTimeline(worldId, timelineId, options),
  listTimelines: (worldId: WorldId) => timelinesRepository.byWorld(worldId),
  listSnapshots: (timelineId: TimelineId) => snapshotsRepository.byTimeline(timelineId),
};

export { mainTimelineId };
