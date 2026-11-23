/**
 * 存档系统：时间线、快照、序列化状态、存档槽、导出格式、叙事历史。
 */

import type { ActionId, EntityId, EventId, QualityScore, TimelineId, TurnId, WorldId } from "./common";

export type { WorldId, TimelineId };
import type { CharacterState, ItemInstance, LocationRuntime, PromiseRecord } from "./character";
import type { GameEvent, ProposedEvent } from "./events";
import type { EventPermissionTier } from "./ai";
import type { MemoryRecord, SummaryRecord } from "./memory";
import type { ContextCorrectionIssue } from "./memory";
import type { QuestState } from "./quests";
import type { LootDrop } from "./loot";
import type { CombatState } from "./combat-session";
import type { ItemDefinition, LocationConnection, LocationDefinition, QuestDefinition, WorldDefinition } from "./world";

/**
 * 校验摘要算法标识（阶段一 P1-5）。
 *
 * 修前摘要只是一个裸字符串：环境缺少 `crypto.subtle` 时会降级到 FNV，
 * 换一台机器（有 subtle）读同一份存档就会「摘要不匹配」——被误判为篡改。
 * 带上算法标识后，校验方可以把「算法不同」降级为 warning 而非硬拒绝。
 */
export type ChecksumAlgorithm = "sha256" | "fnv64";

/** 带算法标识的校验摘要（新格式） */
export interface Checksum {
  alg: ChecksumAlgorithm;
  value: string;
}

/**
 * 存档文件里持久化的摘要：新格式为 `{ alg, value }`，
 * 旧格式为裸字符串（按内容形态推断算法，保持向后兼容）。
 */
export type StoredChecksum = string | Checksum;

export interface TimelineMeta {
  id: TimelineId;
  worldId: WorldId;
  mode?: "roleplay";
  parentTimelineId?: TimelineId;
  /** 从父时间线哪个 seq 分叉 */
  branchFromSeq?: number;
  branchReason?: "rollback" | "manual" | "import";
  createdAt: number;
  label?: string;
  /** Player turn count at the last scheduled memory maintenance attempt. */
  lastMemoryMaintenanceTurn?: number;
  /** Temporary errors fed back to this timeline in context-correction mode. */
  contextCorrections?: ContextCorrectionIssue[];
}

/** 权威状态全量序列化（快照内容） */
export interface SerializedGameState {
  characters: CharacterState[];
  quests: QuestState[];
  items: ItemInstance[];
  locations: LocationRuntime[];
  /**
   * 运行时动态新增的地点（`LOCATION_ADDED` 归约产物；世界文档保持作者原始定义，不含它们）。
   * 快照/导出必须带上，否则「快照之后的增量回放」会丢掉这些地点（事件在快照之前已不再重放）。
   */
  addedLocations?: LocationDefinition[];
  /** 动态新增的连接（与 addedLocations 同批写入） */
  addedConnections?: LocationConnection[];
  /** 动态新增的物品定义（`ITEM_ADDED` 归约产物；世界文档保持作者原始定义） */
  addedItems?: ItemDefinition[];
  /** 运行时动态新增的任务定义（`QUEST_ADDED` 归约产物；世界文档保持作者原始定义） */
  addedQuests?: QuestDefinition[];
  /** 队伍成员（角色 id；缺省 = 空队伍，旧存档兼容） */
  party?: string[];
  /** 未领取战利品随时间线持久化；旧存档缺省为空。 */
  pendingLoot?: LootDrop[];
  /** 战斗检查点；旧快照可从事件流恢复。 */
  combatSession?: CombatState;
  combatRandomState?: number;
  worldTime: number;
  turnCount: number;
  lastEventSeq: number;
  rulesetVersion: number;
  factionRelations: Record<EntityId, number>;
  promises: PromiseRecord[];
  /** 已触发的结局（ENDING_TRIGGERED 事件归约结果） */
  currentEndingId?: EntityId;
  /** 最近一次刷新周任务的周序号（幂等标记；缺省 = 尚未刷新） */
  weeklyWeekIndex?: number;
  /** 开局世界基因种子（确定性多周目初态与演化基准） */
  genesisSeed?: string;
  /** 开局宏观环境变故标签（干旱、庆典、兽潮等） */
  environmentConditions?: string[];
  /** 进行中的阵营战争 */
  activeWars?: Array<{ factionAId: EntityId; factionBId: EntityId; declaredAt: number }>;
}

export interface Snapshot {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  seq: number;
  turnCount: number;
  rulesetVersion: number;
  memoryIndexVersion: number;
  state: SerializedGameState;
  /**
   * 状态摘要（裸值）。
   *
   * 保持字符串而非 `{ alg, value }`：运行时（`GameRuntime.load` / `rollbackTimeline` /
   * 导入）用严格 `===` 比较重算值，改成对象会让所有既有快照被判为损坏，
   * 每次加载退化为全量事件回放。算法标识放在兄弟字段 `checksumAlg`。
   */
  checksum: string;
  /** 摘要算法；缺省视为 `sha256`（旧快照兼容） */
  checksumAlg?: ChecksumAlgorithm;
  /** Event identity at seq, absent in older snapshots. */
  sourceEventId?: string;
  createdAt: number;
  trigger: "periodic" | "quest_major" | "character_death" | "ruleset_change" | "faction_change" | "manual";
}

export interface SaveSlot {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  slotType: "auto" | "manual";
  name: string;
  turnCount: number;
  currentLocationId?: EntityId;
  currentQuestIds: EntityId[];
  lastPlayedAt: number;
  createdAt: number;
  sizeBytes?: number;
  integrity: "ok" | "suspect" | "corrupt";
  lastCheckedAt?: number;
}

/** 游戏状态头信息（gameStates 仓库记录，指向快照与最后事件） */
export interface GameStateHead {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  turnCount: number;
  lastEventSeq: number;
  /** Rotated on each authoritative commit or history rewrite. */
  revision?: string;
  /** Version of the reconstructed entity projections. Absent in older databases. */
  entityCacheVersion?: 6;
  lastSnapshotId?: string;
  worldTime: number;
  rulesetVersion: number;
  memoryIndexVersion: number;
  /** 回合管道状态机（刷新恢复用） */
  pendingTurn?: {
    turnId: TurnId;
    actionId: string;
    stage: "awaiting_ai" | "ai_returned" | "validated" | "committing" | "committed" | "narrated";
    aiResponseRaw?: string;
  };
  updatedAt: number;
}

export interface NarrativeEntry {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  turnId: TurnId;
  seq: number;
  sceneTitle?: string;
  /** 行动结算时玩家所在地点，用于按地点折叠历史（旧记录缺省）。 */
  locationId?: EntityId;
  /** 玩家本轮实际输入，保留连续对话的上下文与历史。 */
  playerMessage?: string;
  /** 本轮明确交互对象，NPC 没有发言时也能归入人物历史。 */
  targetCharacterIds?: EntityId[];
  narration: string;
  dialogue: Array<{ characterId: EntityId; text: string; emotion?: string }>;
  eventIds: EventId[];
  /**
   * 本条叙事对应的事件类型（与 eventIds 同序）。
   * 2026-10-20 新增：重复检测/停滞检测需要事件类型，旧条目缺省视为空数组。
   */
  eventTypes?: string[];
  qualityScore?: QualityScore;
  createdAt: number;
  /** AI 建议的下一步选项（仅 UI 建议，不是已发生事实；最多 4 条，随条目持久化以便刷新后带回） */
  suggestedChoices?: Array<{
    id: string;
    text: string;
    actionType: string;
    parameters: Record<string, unknown>;
    targetIds: EntityId[];
  }>;
}

/** AI 提议事件记录（confirm 级：待玩家确认后才落地；auto/conditional 直接落地不入库） */
export interface AiProposalRecord {
  /** 去重键：`prop-${turnId}-${index}-${hash8}` */
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  /** 来源玩家回合 */
  turnId: TurnId;
  /** 该回合自动批的幂等键 `ai-prop-${turnId}` */
  batchActionId: ActionId;
  /** AI 返回 proposedEvents 中的下标 */
  index: number;
  /** 待落地事件 */
  event: ProposedEvent;
  /** 本仓库只存 "confirm" */
  tier: Extract<EventPermissionTier, "confirm">;
  /** 确认卡片文案 */
  confirmPrompt: string;
  status: "pending" | "landed" | "rejected" | "stale";
  createdAt: number;
  resolvedAt?: number;
}

/** 导出文件格式 */
export interface SaveFile {
  formatVersion: number;
  exportedAt: number;
  meta: { engineVersion: string; slotName?: string; turnCount: number; allTimelinesIncluded?: boolean };
  world: WorldDefinition;
  timelines: TimelineMeta[];
  activeTimelineId: TimelineId;
  events: GameEvent[];
  memories: MemoryRecord[];
  summaries: SummaryRecord[];
  snapshots: Snapshot[];
  narrativeHistory: NarrativeEntry[];
  gameState: SerializedGameState;
  /** 按插件 saveData 策略处理 */
  pluginData?: Record<string, unknown>;
  /**
   * 对以上内容的摘要（不含 checksum 字段本身）。
   * 新导出写入 `{ alg, value }`；旧存档的裸字符串仍可读（按内容推断算法）。
   */
  checksum: StoredChecksum;
}

/** 导入校验结果 */
export interface ImportValidation {
  ok: boolean;
  errors: string[];
  warnings: string[];
  preview?: {
    worldName: string;
    turnCount: number;
    eventCount: number;
    timelineCount: number;
    formatVersion: number;
  };
}

/** 分支创建参数 */
export interface BranchOptions {
  label?: string;
  /** 分支原因：手动分支 / 从回档点派生 */
  reason?: "manual" | "rollback";
}

/** 回档结果 */
export interface RollbackResult {
  timelineId: TimelineId;
  restoredSeq: number;
  removedEvents: number;
  removedSnapshots: number;
  removedMemories: number;
  /** 一并清理的待确认 AI 提议数（P1-8：其断言的回合已被删除，不得再落地） */
  removedProposals?: number;
  turnCount: number;
}

/** 存档诊断结果（完整性 + 损坏定位 + 修复记录） */
export interface SaveDiagnostics {
  timelineId: TimelineId;
  ok: boolean;
  problems: Array<{ severity: "error" | "warning"; code: string; detail: string }>;
  repaired?: { removedEvents: number; removedMemories: number; removedSnapshots: number };
  checkedAt: number;
}

/** 修复执行参数 */
export interface RepairOptions {
  /**
   * 允许「全量清除」：连续前缀为空（`lastValidSeq === 0`）时，修复等价于删光整条时间线。
   * 缺省拒绝并提示先导出原始数据。
   */
  allowFullWipe?: boolean;
}

/** 导入参数（分块与进度回调） */
export interface ImportOptions {
  /** 每批写入条数（默认 500） */
  chunkSize?: number;
  onProgress?: (stage: string, done: number, total: number) => void;
}

/** 导入结果 */
export interface SaveImportResult {
  worldId: WorldId;
  timelineId: TimelineId;
  /** 因 ID 冲突而重命名为副本 */
  renamed: boolean;
  warnings: string[];
  preview?: ImportValidation["preview"];
}
