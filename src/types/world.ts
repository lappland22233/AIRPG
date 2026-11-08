/**
 * 世界定义：世界创建器的产物（WorldDefinition 及其全部子结构）。
 */

import type { EntityId, RuleCondition, RuleEffect, WorldId } from "./common";
import type { ErrorCorrectionMode, MemoryPromptCorrection, MemorySensitivity, ContextLength } from "./memory";

export type WorldStyle =
  | "fantasy"
  | "sci_fi"
  | "modern"
  | "post_apocalyptic"
  | "mystery"
  | "cthulhu"
  | "custom";

export interface WorldLore {
  history: string[];
  naturalLaws: string[];
  techLevel: string;
  supernaturalRules: string[];
}

export interface AttributeDefinition {
  id: EntityId;
  name: string;
  abbreviation: string;
  min: number;
  max: number;
  defaultValue: number;
  description: string;
  affects?: string[];
  isPrimary: boolean;
}

export interface RuleFormulas {
  maxHp: string;
  maxMp: string;
  maxStamina: string;
  attack: string;
  defense: string;
  hitChance: string;
  damage: string;
  critChance: number;
  critMultiplier: number;
  expRequired: string;
  levelCap: number;
}

export interface CombatRules {
  turnOrder: "speed" | "initiative_roll" | "alternating";
  actionPointsPerTurn: number;
  allowRetreat: boolean;
  allowSurrender: boolean;
  deathEnabled: boolean;
  lootRules: "auto" | "manual" | "prompt";
}

export interface ScheduledEventRule {
  id: string;
  worldTimeTrigger: number;
  eventType: string;
  payload: Record<string, unknown>;
}

/** 周任务规则（可选块：缺省取默认值，老世界文档天然兼容） */
export interface WeeklyQuestRules {
  /** 是否启用周任务（默认 true） */
  enabled: boolean;
  /** 周期长度（游戏日），跨周刷新并作废未完成项（默认 7） */
  periodDays: number;
  /** 每周生成条数（默认 3） */
  questsPerWeek: number;
  /** 候选池为空时是否自动派生兜底任务（默认 true） */
  autoDeriveWhenPoolEmpty: boolean;
  /** 派生兜底任务是否也参与结局加权（默认 true） */
  derivedEndingInfluence: boolean;
}

export interface TimeRules {
  startWorldTime: number;
  minutesPerTurnBase: number;
  dayNightCycle: boolean;
  scheduledEvents: ScheduledEventRule[];
  /** 周任务规则（可选：缺省用 createDefaultWeeklyQuestRules） */
  weekly?: WeeklyQuestRules;
}

export interface InventoryRules {
  weightLimitEnabled: boolean;
  baseCarryWeight: number;
  stackableByDefault: boolean;
  tradeAtomicityRequired: true;
}

export interface MemoryRetentionRules {
  sLevelNeverDrop: true;
  summaryTriggerTurns: number;
  compressionEnabled: boolean;
  retentionWeights: RetrievalWeights;
}

export interface RetrievalWeights {
  relevance: number;
  importance: number;
  recency: number;
  causalRelevance: number;
  entityMatch: number;
}

export interface EventLegalityRules {
  aiMayProposeHiddenEvents: boolean;
  aiMayProposeIrreversibleEvents: boolean;
  maxAiProposedEventsPerTurn: number;
}

export interface EndingConditionRule {
  endingId: EntityId;
  conditions: RuleCondition[];
}

export interface WorldRuleset {
  version: number;
  effectiveFrom: number;
  createdAt: number;
  changedBy: "world_creator" | "in_game_edit" | "plugin" | "migration";
  changeNote?: string;
  formulas: RuleFormulas;
  combat: CombatRules;
  time: TimeRules;
  inventory: InventoryRules;
  memoryRetention: MemoryRetentionRules;
  eventLegality: EventLegalityRules;
  endingConditions: EndingConditionRule[];
  /** 结局选择策略（缺省 "influence_weighted"；无 endingInfluences 命中时全零分退化为声明顺序） */
  endingSelection?: "first_match" | "influence_weighted";
}

/** 技能各项效果可指向所选目标或施法者；旧定义默认指向目标。 */
export type SkillEffect = RuleEffect & { recipient?: "target" | "self" };

export interface SkillDefinition {
  id: EntityId;
  name: string;
  description: string;
  type: "active" | "passive";
  /** 旧定义：伤害技能默认为 enemy，其余默认为 self。 */
  target?: "self" | "ally" | "enemy" | "any";
  maxLevel: number;
  cost?: { resource: "mp" | "stamina"; amount: number | string };
  cooldownTurns?: number;
  damageMultiplier?: string;
  effects?: SkillEffect[];
  /** 作者允许角色不消耗资源自行学习并逐级提升；旧定义默认不开放。 */
  trainable?: boolean;
  requirements?: RuleCondition[];
}

export interface ClassDefinition {
  id: EntityId;
  name: string;
  description: string;
  primaryAttributes: EntityId[];
  growthCurve: Record<string, number>;
}

export interface RaceDefinition {
  id: EntityId;
  name: string;
  description: string;
  attributeModifiers: Record<string, number>;
  traits: string[];
}

export interface PoiRewardDefinition {
  gold?: number;
  items?: Array<{ itemId: EntityId; count: number }>;
  experience?: number;
  buffEffectId?: string;
  knowledgeFactId?: string;
  discoveredPoiId?: EntityId;
}

export interface PoiActionDefinition {
  actionId: string;
  label: string;
  requiredAttribute?: string;
  dc?: number;
  consumeItemId?: EntityId;
  rewards?: PoiRewardDefinition;
  failureEffect?: RuleEffect;
}

export interface PointOfInterestDefinition {
  id: EntityId;
  name: string;
  type: "chest" | "shrine" | "gathering" | "mechanism" | "ruins" | "custom";
  description: string;
  discoveredByDefault?: boolean;
  actions: PoiActionDefinition[];
  isDepleted?: boolean;
  respawnMinutes?: number;
}

export interface LocationDefinition {
  id: EntityId;
  name: string;
  description: string;
  type: "town" | "wilderness" | "dungeon" | "interior" | "special";
  regionId?: EntityId;
  dangerLevel: number;
  discoveredByDefault: boolean;
  enterConditions?: RuleCondition[];
  /** 临时私人场景：玩家在场时仅允许受邀者进入；离开后不再限制。 */
  privateScene?: { originId: EntityId; participantIds: EntityId[] };
  /** 地点内兴趣点（宝箱/神殿/机关/采集点等） */
  pointsOfInterest?: PointOfInterestDefinition[];
}

export interface RecipeMaterial {
  itemId: EntityId;
  count: number;
}

export interface RecipeOutput {
  itemId: EntityId;
  count: number;
}

export interface RecipeDefinition {
  id: EntityId;
  name: string;
  category: "blacksmith" | "alchemy" | "cooking" | "custom";
  description?: string;
  inputMaterials: RecipeMaterial[];
  outputItems: RecipeOutput[];
  costGold?: number;
}

export interface LocationConnection {
  id: EntityId;
  fromId: EntityId;
  toId: EntityId;
  travelMinutes: number;
  conditions?: RuleCondition[];
  bidirectional: boolean;
}

export interface FactionDefinition {
  id: EntityId;
  name: string;
  description: string;
  defaultRelation: number;
  relationsToOtherFactions: Record<EntityId, number>;
}

export interface CurrencyDefinition {
  id: EntityId;
  name: string;
  symbol?: string;
  exchangeRateToBase: number;
}

export interface ItemDefinition {
  id: EntityId;
  name: string;
  category: string;
  description: string;
  rarity: "common" | "uncommon" | "rare" | "epic" | "legendary" | "unique";
  weight: number;
  maxStack: number;
  buyPrice?: number;
  sellPrice?: number;
  currencyId: EntityId;
  equipSlot?: string;
  useConditions?: RuleCondition[];
  useEffects?: RuleEffect[];
  durabilityMax?: number;
  unique: boolean;
  tradeable: boolean;
  droppable: boolean;
  consumable: boolean;
}

export interface ObjectiveDefinition {
  objectiveId: string;
  description: string;
  type: "kill" | "collect" | "talk" | "reach" | "custom";
  targetId?: EntityId;
  required: number;
  dynamicRule?: RuleCondition;
}

export interface QuestRewards {
  experience?: number;
  currencies?: Record<EntityId, number>;
  items?: Array<{ itemId: EntityId; quantity: number }>;
  reputation?: Record<EntityId, number>;
  unlocks?: EntityId[];
}

export interface QuestStageDefinition {
  stageIndex: number;
  title: string;
  description: string;
  objectives: ObjectiveDefinition[];
}

export interface QuestDefinition {
  id: EntityId;
  title: string;
  description: string;
  /** 任务类型：主线 / 支线 / 隐藏 / 周任务（weekly 不进世界文档，由候选池或派生器生成） */
  type: "main" | "side" | "hidden" | "weekly";
  repeatable: boolean;
  prerequisites: EntityId[];
  mutuallyExclusiveWith?: EntityId[];
  stages: QuestStageDefinition[];
  objectives: ObjectiveDefinition[];
  successConditions: RuleCondition[];
  failureConditions: RuleCondition[];
  timeoutTurns?: number;
  rewards: QuestRewards;
  relatedCharacters: EntityId[];
  relatedLocations: EntityId[];
  endingInfluences?: EntityId[];
  /** 奖励发放者 NPC（可选）：奖励倍率按玩家对他的好感度算。缺省回退 relatedCharacters[0]，再缺省不加成 */
  rewardGiverNpcId?: EntityId;
  /** 任务分类（普通支线/即兴突发/悬赏委托） */
  category?: "side" | "emergent" | "bounty";
  /** 发起/发布此任务的 NPC ID */
  issuerNpcId?: EntityId;
}

export interface EndingDefinition {
  id: EntityId;
  name: string;
  description: string;
  isGoodEnding: boolean;
}

/** 周任务模板（世界作者配置的候选池条目；抽取算法见 modules/engine/weekly-quest-engine） */
export interface WeeklyQuestTemplate {
  /** 模板 ID：抽取去重与生成 questId 的稳定锚点 */
  id: EntityId;
  title: string;
  description: string;
  objectives: ObjectiveDefinition[];
  /** 多阶段模板（可选）；缺省视为单阶段，objectives 平铺 */
  stages?: QuestStageDefinition[];
  /** 缺省 [{ kind: "questObjectivesCompleted", questId: 自身实例 id }]；不得为空（空 = 立即成功） */
  successConditions?: RuleCondition[];
  /** 缺省 []（周任务不设失败条件，到期走「作废不惩罚」） */
  failureConditions?: RuleCondition[];
  rewards: QuestRewards;
  relatedCharacters?: EntityId[];
  relatedLocations?: EntityId[];
  /** 完成时参与结局加权的结局 ID */
  endingInfluences?: EntityId[];
  /** 奖励发放者 NPC（可选）：奖励倍率按玩家对他的好感度算 */
  rewardGiverNpcId?: EntityId;
}

/** NPC 对玩家的初始关系（四维与好感度；缺省 = 全 0，即陌生人） */
export interface NpcInitialRelationship {
  /** 信任（-100..100）：靠做事积累 */
  trust?: number;
  /** 敌意（-100..100） */
  hostility?: number;
  /** 尊重（-100..100） */
  respect?: number;
  /** 好感度（-100..100）：NPC 对玩家，独立于四维 */
  favorability?: number;
}

/** NPC 招募门禁要求（好感度、信任度、最高敌意容忍度） */
export interface NpcRecruitmentRequirement {
  /** 最低好感度（-100..100，若配置则招募时好感度需达到此值） */
  minFavorability?: number;
  /** 最低信任度（-100..100，若配置则招募时信任度需达到此值） */
  minTrust?: number;
  /** 最高敌意容忍度（若当前敌意超过此值则直接拒绝，默认为 20） */
  maxHostility?: number;
  /** 拒绝招募时的个性化台词或说明 */
  rejectionMessage?: string;
}

/** 世界 NPC 名册条目（开局按名册生成角色，走 CHARACTER_SPAWNED 事件） */
export interface NpcDefinition {
  id: EntityId;
  name: string;
  description: string;
  locationId: EntityId;
  factionId?: EntityId;
  level?: number;
  attributeBonus?: Record<EntityId, number>;
  /**
   * 人物个性提示词：写给模型看的说话风格 / 价值观 / 忌讳 / 习惯（≤200 字）。
   * 会随【在场角色】与【队伍】一起进入提示词，让该角色在长篇叙事里保持一致的人格。
   */
  personality?: string;
  /** 对玩家的初始关系（开局即写入角色关系表，之后只能由事件推进） */
  initialRelationship?: NpcInitialRelationship;
  /** 招募门禁条件（可选）：好感度、信任度门槛与拒绝台词 */
  recruitment?: NpcRecruitmentRequirement;
  /** 初始队友：开局即加入队伍（随玩家移动、同地点参战、可被召唤） */
  isCompanion?: boolean;
}

export interface NarrativeConfig {
  language: string;
  descriptionLength: "short" | "medium" | "long";
  dialogueRatio: number;
  pacing: "slow" | "balanced" | "fast";
  conflictIntensity: "low" | "medium" | "high";
  npcProactivity: number;
  explorationFreedom: number;
  relationshipPace: number;
  freshness: number;
  repetitionSensitivity: "low" | "medium" | "high";
  allowHiddenEvents: boolean;
  allowIrreversibleEvents: boolean;
  /** 可选 NPC 自主决策；只对玩家附近的 NPC 生效，提议仍由规则引擎复核。 */
  npcAgency?: {
    enabled: boolean;
    /** 每回合最多纳入决策的附近 NPC（1..3）。 */
    maxNpcActorsPerTurn: number;
  };
}

export interface ContextBudget {
  maxContextTokens: number;
  fixedPrefixRatio: number;
  stateSceneRatio: number;
  recentRatio: number;
  memoryRatio: number;
  outputReserveRatio: number;
}

export interface MemoryConfig {
  contextBudget: ContextBudget;
  summaryIntervalTurns: number;
  retrievalTopK: number;
  /** Automatic maintenance frequency; old world documents default to medium. */
  maintenanceSensitivity?: MemorySensitivity;
  /** Recent turn and context token preset; old world documents default to medium. */
  contextLength?: ContextLength;
  /** How runtime failures become future prompt corrections. */
  errorCorrectionMode?: ErrorCorrectionMode;
  /** Persistent guidance shared by the world's timelines. */
  promptCorrections?: MemoryPromptCorrection[];
}

/** 教程步骤完成条件（数据驱动，不引入任意代码） */
export type TutorialCompletion =
  /** 命中指定事件类型（targetId 兼容匹配 payload.toLocationId / characterId / questId / event.targetIds） */
  | { kind: "event"; eventType: string; targetId?: EntityId }
  /** 便捷别名：QUEST_ACCEPTED */
  | { kind: "questAccepted"; questId?: EntityId }
  /** 指定任务的指定目标达成（current >= required 或 completed） */
  | { kind: "objectiveCompleted"; questId: EntityId; objectiveId: string }
  /** 仅玩家点「下一步」完成 */
  | { kind: "manual" };

/** 教程步骤可指引的 UI 区域（组件按此高亮；最低实现 = 卡内文字指明） */
export type TutorialHighlight =
  | "goal-card"
  | "suggested-actions"
  | "action-panel"
  | "stream"
  | "quest-link"
  | "topbar-goal"
  | "none";

/** 分步教程步骤 */
export interface TutorialStep {
  /** 稳定 ID：本地进度按此对齐，改文案不丢进度 */
  id: string;
  title: string;
  text: string;
  highlight: TutorialHighlight;
  completeWhen: TutorialCompletion;
  /** 完成后的过渡提示 */
  nextHint?: string;
}

/** 世界开局引导（可选：早期存档与自由创建世界可能没有此字段 = 无开场旁白/无教程） */
export interface WorldIntro {
  /** 开场旁白（新游戏注入叙事流第一条；空串 = 无开场） */
  openingNarration: string;
  /** 开场 sceneTitle（可选） */
  openingTitle?: string;
  /** 分步教程（空数组 = 无教程） */
  tutorialSteps: TutorialStep[];
}

/** 作者确认的剧情骨架；描述世界局势，不替玩家规定行为或结局。 */
export interface StoryMilestone {
  id: string;
  title: string;
  situation: string;
  /** 可选关联真实主线任务，推进以权威任务状态为准。 */
  questId?: EntityId;
}

export interface WorldStory {
  premise: string;
  centralConflict: string;
  canon: string[];
  milestones: StoryMilestone[];
  divergencePolicy?: string;
}

export interface WorldDefinition {
  id: WorldId;
  name: string;
  description: string;
  era: string;
  geography: string;
  socialStructure: string;
  style: WorldStyle;
  customStyle?: string;
  lore: WorldLore;
  /** 固定事实与剧情骨架（老世界缺省时从既有任务推导）。 */
  story?: WorldStory;
  /** 可选的玩家导演模式；缺省为普通游戏。剧情指引由玩家编辑并随世界持久化。 */
  godMode?: { enabled: boolean; directives: string };
  ruleset: WorldRuleset;
  attributeDefinitions: AttributeDefinition[];
  skills: SkillDefinition[];
  /** 作者指定的玩家初始技能；缺省为空，不自动学会世界全部技能。 */
  initialSkills?: Array<{ skillId: EntityId; level: number }>;
  classes: ClassDefinition[];
  races: RaceDefinition[];
  locations: LocationDefinition[];
  connections: LocationConnection[];
  factions: FactionDefinition[];
  items: ItemDefinition[];
  currencies: CurrencyDefinition[];
  quests: QuestDefinition[];
  endings: EndingDefinition[];
  /** 初始 NPC 名册（可选：早期存档的世界定义可能没有此字段） */
  npcs?: NpcDefinition[];
  /** 开局引导（可选：早期存档与自由创建世界无此字段 = 无开场旁白/无教程） */
  intro?: WorldIntro;
  /** 周任务候选池（可选：未配或为空 → 自动派生兜底） */
  weeklyQuestPool?: WeeklyQuestTemplate[];
  /** 生产/锻造/炼金/烹饪配方列表 */
  recipes?: RecipeDefinition[];
  narrativeConfig: NarrativeConfig;
  memoryConfig: MemoryConfig;
  aiConfigId?: EntityId;
  createdAt: number;
  updatedAt: number;
  schemaVersion: number;
}
