/**
 * 插件子系统：manifest、权限、扩展点契约、PluginApi、运行态。
 * 铁律：插件注册的行动/事件仍走统一管道；插件不得直接访问 IndexedDB/Pinia。
 */

import type { Disposable, EntityId, Importance, JsonSchema, RandomSource, WorldId } from "./common";
import type { AiConfig, AiProviderAdapter } from "./ai";
import type { CharacterState } from "./character";
import type { QuestState } from "./quests";
import type { MemoryRecordInput } from "./memory-input";
import type { GameEvent, ProposedEvent } from "./events";
import type { WorldTemplate } from "./common";

export type PluginPermission =
  | "actionType:register"
  | "eventType:register"
  | "formula:override"
  | "questCondition:register"
  | "narrativeHook:register"
  | "memoryExtractor:register"
  | "aiProvider:register"
  | "uiPanel:register"
  | "worldTemplate:register"
  | "debugTab:register"
  | "saveMigrator:register"
  | "memory:read"
  | "memory:write"
  | "ai:invoke"
  | "storage:namespaced";

/** 敏感权限：需要用户在插件管理页显式授权 */
export const SENSITIVE_PERMISSIONS: ReadonlySet<PluginPermission> = new Set<PluginPermission>([
  "formula:override",
  "memory:read",
  "memory:write",
  "ai:invoke",
  "aiProvider:register",
  "uiPanel:register",
  "saveMigrator:register",
]);

export type PluginExtensionPointKind =
  | "actionType"
  | "eventType"
  | "formula"
  | "questCondition"
  | "narrativeHook"
  | "memoryExtractor"
  | "aiProvider"
  | "uiPanel"
  | "worldTemplate"
  | "debugTab"
  | "saveMigrator";

export interface PluginManifest {
  /** 全局唯一，反向域名风格 */
  id: string;
  name: string;
  /** semver */
  version: string;
  /** 兼容引擎版本范围，如 ">=0.1.0 <1.0.0" */
  engineRange: string;
  schemaVersion: number;
  /** 数据结构架构版本（正整数，默认 1）。当插件升级并且数据结构发生变化时递增。 */
  dataSchemaVersion?: number;
  /** "builtin:<moduleId>" 或外链 .js URL */
  entry: string;
  permissions: PluginPermission[];
  extensionPoints: Array<{ kind: PluginExtensionPointKind; target: string }>;
  saveData: "included" | "excluded" | "redacted";
  dependencies?: Record<string, string>;
  conflicts?: string[];
  description?: string;
  author?: string;
  homepage?: string;
}

export type PluginStatus = "installed" | "enabled" | "disabled" | "isolated" | "error";

export interface PluginInstance {
  id: string;
  manifest: PluginManifest;
  status: PluginStatus;
  grantedPermissions: PluginPermission[];
  installedAt: number;
  updatedAt: number;
  errorInfo?: { message: string; at: number; failures: number };
  source: "builtin" | "external";
  /** Old external plugins migrate to sandbox; trusted-main requires an explicit per-version approval. */
  executionMode?: "sandbox" | "trusted-main";
  trustedApproval?: { entry: string; version: string; approvedAt: number };
}

/** 命名空间存储（随存档保存） */
export interface PluginStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  set<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** 显式选择一个世界的数据命名空间；插件不得跨世界共享本地数据。 */
  forWorld(worldId: WorldId): PluginStorage;
}

export interface PluginLogger {
  debug(message: string, detail?: unknown): void;
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
}

/** 状态读取器（只读门面） */
export interface StateReader {
  getCharacter(id: EntityId): CharacterState | undefined;
  getQuest(id: EntityId): QuestState | undefined;
  listCharacters(): CharacterState[];
  hasKnowledge(characterId: EntityId, factId: string): boolean;
  getWorldTime(): number;
  getTurnCount(): number;
  getRulesetVersion(): number;
}

export interface ActionExecuteInput {
  actorId: EntityId;
  targetIds: EntityId[];
  parameters: Record<string, unknown>;
}

export interface ActionExecuteContext {
  worldId: WorldId;
  timelineId: string;
  rulesetVersion: number;
  random: RandomSource;
  readState: StateReader;
  /**
   * 引擎内部上下文：核心行动类型使用（只读）。
   * 插件行动只应依赖 readState —— 对 gameState 的任何修改都不会持久化
   * （状态只能由 applyEvents 从事件重建）。
   */
  gameState?: import("./engine-state").GameState;
  /** 引擎内部：本次行动的随机判定记录（调试/复现） */
  rolls?: import("./random-record").RandomRecord[];
  /** 引擎内部：当前战斗会话（战斗类行动使用） */
  combat?: import("./combat-session").CombatState;
}

export interface ActionTypeDefinition {
  type: string;
  label: string;
  description: string;
  parameterSchema: JsonSchema;
  /** 纯函数：只读 ctx，产出待提交事件；禁止直接改状态 */
  execute(input: ActionExecuteInput, ctx: ActionExecuteContext): ProposedEvent[];
}

export interface EventTypeDefinition {
  type: string;
  payloadSchema: JsonSchema;
  importance: Importance;
  description: string;
  /**
   * 事件归约器（可选）：插件事件由插件自行归约进权威状态。
   * 必须为纯函数式原地修改（与核心事件一致）；异常由管道捕获。
   */
  reduce?: (state: import("./engine-state").GameState, event: import("./events").GameEvent) => void;
}

/** 插件数据按世界隔离；新主键编码 [worldId, pluginId, key]，缺 worldId 表示旧全局记录。 */
export interface PluginDataRecord {
  id: string;
  pluginId: string;
  key: string;
  /** 缺失表示旧版本的全局数据；仅经用户选择目标世界后迁移。 */
  worldId?: WorldId;
  dataSchemaVersion?: number;
  value: unknown;
  updatedAt: number;
}

export interface FormulaDefinition {
  name: string;
  expression: string;
  overrideBuiltin: boolean;
}

export interface QuestConditionDefinition {
  id: string;
  evaluate(input: Record<string, unknown>, ctx: StateReader): boolean;
}

export type NarrativeHookPhase = "before_generate" | "after_generate" | "on_repetition";

export interface NarrativeHookPayload {
  worldId: WorldId;
  timelineId: string;
  turnId: string;
  narrationDraft?: string;
  action?: { type: string; actorId: EntityId; parameters: Record<string, unknown> | Promise<Record<string, unknown>>;};
  repetitionReport?: unknown;
}

export interface NarrativeHookResult {
  /** 追加到 Prompt 的文本（before_generate） */
  promptAddendum?: string;
  /** 修改后的草稿（after_generate，仅未提交草稿） */
  narration?: string;
}

export interface NarrativeHookDefinition {
  id: string;
  phase: NarrativeHookPhase;
  handler: (payload: NarrativeHookPayload) => NarrativeHookResult | void | Promise<NarrativeHookResult | void>;
}

export interface MemoryExtractorDefinition {
  id: string;
  extract(events: GameEvent[], ctx: StateReader): MemoryRecordInput[];
}

/** 插件 AI 适配器配置：剔除 apiKey，真实凭据由宿主在请求时注入 */
export type PluginAiConfig = Omit<AiConfig, "apiKey">;

export interface AiProviderDefinition {
  id: string;
  createAdapter(config: PluginAiConfig): AiProviderAdapter;
}

export interface UiPanelDefinition {
  id: string;
  title: string;
  location: "game-right" | "character" | "debug" | "settings";
  componentKey: string;
}

export interface WorldTemplateDefinition {
  id: string;
  template: WorldTemplate;
}

export interface DebugTabDefinition {
  id: string;
  title: string;
  componentKey: string;
}

export interface SaveMigratorDefinition {
  id: string;
  fromVersion: number;
  toVersion: number;
  migrate(save: unknown): unknown;
}

export interface PluginDataMigrationContext {
  worldId?: WorldId;
  fromVersion: number;
  toVersion: number;
}

export type PluginDataMigrationHandler = (
  values: Record<string, unknown>,
  ctx: PluginDataMigrationContext,
) => Record<string, unknown> | Promise<Record<string, unknown>>;

export interface PluginDataMigrationStep {
  fromVersion: number;
  toVersion: number;
  migrate: PluginDataMigrationHandler;
}

export type PluginSaveRedactor = (
  values: Record<string, unknown>,
  ctx: { worldId: WorldId; pluginId: string },
) => Record<string, unknown> | Promise<Record<string, unknown>>;

/** 插件门面：一切引擎能力经此访问 */
export interface PluginApi {
  readonly pluginId: string;
  registerActionType(def: ActionTypeDefinition): Disposable;
  registerEventType(def: EventTypeDefinition): Disposable;
  registerFormula(def: FormulaDefinition): Disposable;
  registerQuestCondition(def: QuestConditionDefinition): Disposable;
  registerNarrativeHook(def: NarrativeHookDefinition): Disposable;
  registerMemoryExtractor(def: MemoryExtractorDefinition): Disposable;
  registerAiProvider(def: AiProviderDefinition): Disposable;
  registerUiPanel(def: UiPanelDefinition): Disposable;
  /** 注册插件组件（componentKey → Vue 组件；宿主按 componentKey 解析渲染） */
  registerUiComponent(key: string, component: unknown): Disposable;
  registerWorldTemplate(def: WorldTemplateDefinition): Disposable;
  registerDebugTab(def: DebugTabDefinition): Disposable;
  registerSaveMigrator(def: SaveMigratorDefinition): Disposable;
  /** 注册插件内部数据版本迁移器 */
  registerDataMigrator(step: PluginDataMigrationStep): Disposable;
  /** 注册存档导出时的脱敏清洗器（当 manifest.saveData 为 "redacted" 时生效） */
  registerSaveRedactor(redactor: PluginSaveRedactor): Disposable;
  storage: PluginStorage;
  log: PluginLogger;
  hasPermission(p: PluginPermission): boolean;
}

/** 插件入口模块约定 */
export interface PluginModule {
  manifest: PluginManifest;
  setup(api: PluginApi): void | Promise<void>;
  teardown?(): void | Promise<void>;
  /** 插件数据版本迁移步骤表（按 fromVersion -> toVersion 逐级迁移） */
  dataMigrators?: PluginDataMigrationStep[];
  /** 插件数据整体版本迁移函数 */
  migrateData?: PluginDataMigrationHandler;
  /** 导出存档时对本插件数据执行脱敏清洗（当 manifest.saveData 为 "redacted" 时触发） */
  redactSaveData?: PluginSaveRedactor;
}
