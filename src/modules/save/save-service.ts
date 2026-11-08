/**
 * 存档服务：全量 SaveFile 收集/导出、八步校验导入（分块写入）、
 * 手动快照、回档、分支、完整性诊断的统一门面。
 */

import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import { checksumOf, inferChecksumAlgorithm } from "@/db/checksum";
import { runInTransaction } from "@/db/indexed-db";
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
  SerializedGameState,
  TimelineMeta,
  WorldId,
  TimelineId,
} from "@/types/save";
import type { MemoryRecord, SummaryRecord } from "@/types/memory";
import type { CombatState } from "@/types/combat-session";
import type { WorldDefinition } from "@/types/world";
import type { PluginDataRecord, PluginInstance } from "@/types/plugin";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { normalizeWorldDefinition } from "@/modules/world/world-serializer";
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
import { charactersRepository } from "@/db/repositories/characters-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { itemsRepository } from "@/db/repositories/items-repository";
import { questsRepository } from "@/db/repositories/quests-repository";
import { applyEvents, createEmptyState, deserializeState, serializeState, type GameState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { backfillQuestDeadlines } from "@/modules/engine/quest-deadline";
import { countPlayerTurns } from "@/modules/engine/turn-count";
import { verifyEventChain } from "@/modules/engine/event-store";
import { SeedableRandom } from "@/modules/engine/random-source";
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

/**
 * 用事务内预取的数据在内存里重建权威状态（P0-1）。
 *
 * `GameRuntime.load` 自己会开事务读库，无法在导出事务内调用；引擎不在本任务的
 * 可改范围内，因此这里按 `load()` 的口径逐行对齐重建：快照选取（摘要不符则跳过）、
 * 回合数的权威来源（完整事件链 > 状态头）、任务截止时间回填、战斗会话从事件流恢复。
 * 差异：不做 `assertConditionsRegistered`（引擎侧私有静态方法）——导出不应因插件未启用而失败。
 */
async function rebuildSerializedState(
  world: WorldDefinition,
  timelineId: TimelineId,
  events: GameEvent[],
  snapshots: Snapshot[],
  head: GameStateHead | undefined,
): Promise<SerializedGameState | null> {
  if (events.length === 0 && !head) return null;

  const maxSeq = events.reduce((max, event) => Math.max(max, event.seq), 0);
  const chain = verifyEventChain(events);
  const candidates = snapshots.filter((snapshot) => snapshot.seq <= maxSeq).sort((a, b) => b.seq - a.seq);

  let state: GameState | undefined;
  let snapshotSeq = 0;
  for (const candidate of candidates) {
    if ((await checksumOf(candidate.state)) !== candidate.checksum) continue;
    try {
      state = deserializeState(candidate.state, world, timelineId);
      snapshotSeq = candidate.seq;
      break;
    } catch {
      // 与 GameRuntime.load 一致：结构不合法的快照跳过，退化为事件回放
    }
  }
  if (state) {
    applyEvents(state, events.filter((event) => event.seq > snapshotSeq));
  } else {
    state = createEmptyState(world, timelineId);
    instantiateQuests(state);
    applyEvents(state, events);
  }

  state.lastEventSeq = Math.max(maxSeq, head?.lastEventSeq ?? 0, state.lastEventSeq);
  // 完整事件链是回合数的权威来源；损坏或不完整时保留状态头以便诊断。
  const completeLog = chain.ok && events.length > 0 && (!head || head.lastEventSeq === maxSeq);
  state.turnCount = completeLog ? countPlayerTurns(events) : (head?.turnCount ?? countPlayerTurns(events));
  state = backfillQuestDeadlines(state, events, completeLog);

  // 战斗会话从完整事件流恢复，不依赖状态快照是否包含战斗字段。
  let combat: CombatState | undefined = state.combatSession ? deepClone(state.combatSession) : undefined;
  let random = new SeedableRandom(
    combat && Number.isFinite(state.combatRandomState) ? (state.combatRandomState as number) : Date.now() >>> 0,
  );
  for (const event of events) {
    if (event.type === "COMBAT_SESSION_UPDATED") {
      const session = event.payload.session as CombatState | undefined;
      if (session && typeof session.id === "string" && Array.isArray(session.turnOrder) && Array.isArray(session.participants)) {
        combat = structuredClone(session);
        combat.worldId = world.id;
        combat.timelineId = timelineId;
        combat.commandSequence ??= 0;
        const rawSeed = Number(event.payload.randomState);
        if (!Number.isFinite(rawSeed) || rawSeed < 0) {
          throw new Error(
            `战斗检查点 randomState 非法（${String(event.payload.randomState)}）：` +
            `必须为非负有限数。事件 id=${event.id}，seq=${event.seq}`,
          );
        }
        random = new SeedableRandom(rawSeed);
      }
    } else if (event.type === "COMBAT_ENDED" && combat && combat.id === event.payload.combatId) {
      combat.status = event.payload.outcome as CombatState["status"];
    }
  }
  if (combat) {
    state.combatSession = deepClone(combat);
    state.combatRandomState = random.snapshot();
  }
  return serializeState(state);
}

/** 收集世界/时间线的全量存档内容（不含 API 密钥；插件数据按策略处理） */
export async function collectSaveFile(worldId: WorldId, timelineId: TimelineId): Promise<SaveFile> {
  const collected = await collectExportData(worldId);
  const world = collected.world;
  if (!world) throw new Error(`世界不存在：${worldId}`);
  const timelines = collected.timelines;
  if (!timelines.some((timeline) => timeline.id === timelineId)) throw new Error(`时间线不存在：${timelineId}`);

  const events = collected.events;
  const memories = collected.memories;
  const summaries = collected.summaries;
  const snapshots = collected.snapshots;
  const narrativeHistory = collected.narrativeHistory.sort((a, b) => a.seq - b.seq);

  // 事务已提交，下面都是纯内存/异步计算（摘要、插件异步脱敏）
  const timelineEvents = events.filter((event) => event.timelineId === timelineId);
  const timelineSnapshots = snapshots.filter((snapshot) => snapshot.timelineId === timelineId);
  const rebuilt = await rebuildSerializedState(
    world,
    timelineId,
    timelineEvents,
    timelineSnapshots,
    collected.heads.get(timelineId),
  );
  const gameState: SerializedGameState = rebuilt
    ?? (() => {
      const state = createEmptyState(world, timelineId);
      instantiateQuests(state);
      return serializeState(state);
    })();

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
async function rollbackWritten(written: WrittenRecords, worldId?: string): Promise<void> {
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

    if (worldId) {
      const [chars, locs, items, quests] = await Promise.all([
        charactersRepository.byIndex("worldId", worldId),
        locationsRepository.byIndex("worldId", worldId),
        itemsRepository.byIndex("worldId", worldId),
        questsRepository.byIndex("worldId", worldId),
      ]);
      await Promise.all([
        charactersRepository.deleteMany(chars.map((c) => c.id)),
        locationsRepository.deleteMany(locs.map((l) => l.id)),
        itemsRepository.deleteMany(items.map((i) => i.id)),
        questsRepository.deleteMany(quests.map((q) => q.id)),
      ]);
    }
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
      const newChecksum = await checksumOf(state);
      return {
        ...deepClone(snapshot),
        id: `snap_${uuid()}`,
        worldId: newWorldId,
        timelineId,
        state,
        checksum: newChecksum,
        checksumAlg: inferChecksumAlgorithm(newChecksum),
      };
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

  const activeTimelineId = mapTimeline(save.activeTimelineId);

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
    const worldTime = t.id === activeTimelineId
      ? save.gameState.worldTime
      : (lastSnapshot?.state.worldTime ?? world.ruleset.time.startWorldTime);
    return {
      id: GameStatesRepository.headId(newWorldId, t.id),
      worldId: newWorldId,
      timelineId: t.id,
      turnCount: deriveTurnCount(tlEvents),
      lastEventSeq: lastSeq,
      worldTime,
      rulesetVersion: world.ruleset.version,
      memoryIndexVersion: 0,
      lastSnapshotId: lastSnapshot?.id,
      updatedAt: Date.now(),
    };
  });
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
    await rollbackWritten(written, newWorldId);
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
  repair: (worldId: WorldId, timelineId: TimelineId, options?: RepairOptions): Promise<SaveDiagnostics> =>
    repairTimeline(worldId, timelineId, options),
  listTimelines: (worldId: WorldId) => timelinesRepository.byWorld(worldId),
  listSnapshots: (timelineId: TimelineId) => snapshotsRepository.byTimeline(timelineId),
};

export { mainTimelineId };
