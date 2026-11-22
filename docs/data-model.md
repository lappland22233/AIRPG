# Worldloom Engine 数据模型

> 本文档是全部核心类型契约的唯一描述源，落地为 `src/types/*.ts`。任何模块新增字段必须先改本文档与 types，再改实现。

## 1. 标识约定

| 类型 | 说明 |
| --- | --- |
| `EntityId` | 实体 ID（角色/地点/物品/任务/势力等），字符串，UUID v4（Web Crypto 生成） |
| `TimelineId` | 时间线 ID；主时间线为 `${worldId}:main`，回档分支为 `${worldId}:<uuid>`（跨世界唯一） |
| `TurnId` | 回合 ID，一回合一次玩家行动 |
| `ActionId` | 行动 ID，幂等键 |
| `EventId` | 事件 ID |
| `WorldId` | 世界 ID |

```ts
type EntityId = string;
type TimelineId = string;   // "main" | uuid
type TurnId = string;
type ActionId = string;
type EventId = string;
type WorldId = EntityId;
```

## 2. 行动与事件

```ts
interface GameAction {
  id: ActionId;              // 幂等键，提交前生成
  turnId: TurnId;
  type: string;              // 行动类型，须在 ActionTypeRegistry 注册（核心或插件）
  actorId: EntityId;
  targetIds: EntityId[];
  parameters: Record<string, unknown>; // 受行动类型 Schema 约束
  source: "player" | "npc" | "ai_proposal" | "system";
  createdAt: number;         // wall-clock（仅诊断用，不进入稳定 Prompt 前缀）
  rulesetVersion: number;    // 结算所依据的规则版本
}

type Importance = "S" | "A" | "B" | "C";

interface GameEvent {
  id: EventId;
  timelineId: TimelineId;
  turnId: TurnId;
  seq: number;               // 时间线内单调递增
  type: string;              // 事件类型，须在 EventTypeRegistry 注册
  actorId?: EntityId;
  targetIds: EntityId[];
  payload: Record<string, unknown>; // 受事件类型 Schema 约束
  occurredAt: number;        // 世界内时间戳（time-engine 的世界时钟）
  sourceActionId: ActionId;
  countsAsPlayerTurn?: boolean; // 新事件明确标记探索回合；旧事件按行动来源推导
  rulesetVersion: number;
  causationIds?: EventId[];  // 因果关联
  importance: Importance;
}

// 待提交事件（结算产物，尚未成为事实）
interface ProposedEvent {
  type: string;
  actorId?: EntityId;
  targetIds?: EntityId[];
  payload: Record<string, unknown>;
  reason: string;            // 结算/提议理由（调试可见）
  importance: Importance;
}
```

事件不可变：提交后禁止 update/delete；纠错用补偿事件或新分支。`seq` 连续性由 integrity-checker 校验。

### 核心事件类型目录（第一批）

| type | payload 关键字段 | importance |
| --- | --- | --- |
| `PLAYER_MOVED` | fromLocationId, toLocationId, travelCost | B |
| `ITEM_ACQUIRED` | itemId, quantity, instanceId?, source | A（唯一物品 S） |
| `ITEM_CONSUMED` | itemId, instanceId, effect | B |
| `GOLD_CHANGED` | currencyId, delta, reason, balanceAfter | B |
| `DAMAGE_APPLIED` | targetId, amount, damageType, crit, hpAfter | B |
| `CHARACTER_DIED` | characterId, cause, locationId | S |
| `QUEST_ACCEPTED` / `QUEST_STAGE_CHANGED` / `QUEST_COMPLETED` / `QUEST_FAILED` | questId, stage?, objectives? | A/S |
| `RELATION_CHANGED` | subjectId, targetId, dimension, delta, valueAfter | A |
| `FAVORABILITY_CHANGED` | subjectId（NPC）, targetId（玩家）, delta, valueAfter, reason | A |
| `FACTION_REPUTATION_CHANGED` | factionId, delta, valueAfter | A |
| `WORLD_TIME_ADVANCED` | from, to, reason | B |
| `NPC_LEARNED_FACT` | npcId, factId, sourceEventId, knowledgeKind | A |
| `PROMISE_MADE` / `PROMISE_BROKEN` / `PROMISE_FULFILLED` | promiseId, npcId, description | S |
| `RULESET_CHANGED` | fromVersion, toVersion, changedBy, diffSummary | S |
| `STATUS_EFFECT_ADDED` / `STATUS_EFFECT_REMOVED` | characterId, effectId, duration | B |
| `COMBAT_STARTED` / `COMBAT_ENDED` | combatId, participants, outcome | A |
| `CHARACTER_SPAWNED` / `CHARACTER_REVIVED` | characterId（仅规则允许时） | S |
| `ENDING_TRIGGERED` | endingId（由 ruleset.endingConditions 派生，不可逆） | S |
| `WEEKLY_QUEST_ASSIGNED` | questId, weekIndex, expiresAtWorldTime, definition（QuestDefinition 快照） | A |
| `WEEKLY_QUESTS_ROLLED` | weekIndex, fromWeekIndex, expiresAtWorldTime, questIds, expiredIds | A |
| `WEEKLY_QUEST_EXPIRED` | questId, weekIndex, reason（到期作废，不惩罚） | B |

插件可注册新 type，但必须提供 payload Schema 并通过权限校验。

结局判定：每次提交后在权威状态上派生求值 `ruleset.endingConditions`，收集**全部**「条件全部满足」的候选结局（条件为空的规则视为不满足，避免开局自动触发），再按 `ruleset.endingSelection` 选一个（`first_match` = 声明顺序最早；`influence_weighted` = 加权最高，同分取声明顺序最早），记录 `ENDING_TRIGGERED`；已触发结局不再重复触发，状态字段为 `currentEndingId`。

### AI 提议事件落地

AI 的 `proposedEvents` 经 `output-validator` 四级权限分级后按下列策略进入回合管道（`GameRuntime.submitProposals`）：

| 权限级 | 策略 |
| --- | --- |
| `auto` | 落地前执行完整规则复核，通过即落地 |
| `conditional` | 落地前执行同一套完整规则复核，逐条剔除不通过者，其余落地 |
| `confirm` | 写入 `aiProposals` 仓库，由玩家在 UI 上逐条确认后落地；下一玩家回合未确认者标 `stale` |
| `restricted` | 直接拒绝（不可逆事件等） |

落地机制：**独立的后续 `GameAction`（`source: "ai_proposal"`），与玩家回合同 `turnId`，但不推进 `turnCount`**
（否则污染任务超时判定与周任务周期）。幂等键：自动批 `ai-prop-${turnId}`、确认单条 `ai-confirm-${proposalId}`。
失败隔离硬约束：**已提交的玩家回合与叙事显示绝不回滚**。Schema 失败或派生不收敛时整批拒绝；归约失败逐条隔离，全部失败时不写入事件。

## 3. 世界定义（WorldDefinition）

世界创建器的产物，版本化存档于 `worlds` 仓库。

```ts
interface WorldDefinition {
  id: WorldId;
  name: string;
  description: string;
  era: string;                    // 时代
  geography: string;              // 地理
  socialStructure: string;        // 社会结构
  style: WorldStyle;              // fantasy | sci-fi | modern | post_apocalyptic | mystery | cthulhu | custom
  customStyle?: string;
  lore: WorldLore;
  ruleset: WorldRuleset;          // 规则集（含版本号）
  attributeDefinitions: AttributeDefinition[];
  skills: SkillDefinition[];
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
  npcs?: NpcDefinition[];         // 初始 NPC 名册（开局按名册生成，走 CHARACTER_SPAWNED 事件）
  intro?: WorldIntro;             // 开局引导（可选：早期存档与自由创建世界无此字段 = 无开场旁白/无教程）
  weeklyQuestPool?: WeeklyQuestTemplate[];  // 周任务候选池（可选：未配或为空 → 自动派生兜底）
  narrativeConfig: NarrativeConfig;
  memoryConfig: MemoryConfig;
  aiConfigId?: EntityId;          // 引用 aiConfigs 仓库
  createdAt: number;
  updatedAt: number;
  schemaVersion: number;          // 世界数据 schema 版本
}

type WorldStyle = "fantasy" | "sci_fi" | "modern" | "post_apocalyptic" | "mystery" | "cthulhu" | "custom";

interface WorldLore {
  history: string[];             // 历史事件
  naturalLaws: string[];         // 自然法则
  techLevel: string;             // 科技水平
  supernaturalRules: string[];   // 超自然规则
}

interface AttributeDefinition {
  id: EntityId; name: string; abbreviation: string;
  min: number; max: number; defaultValue: number;
  description: string;
  affects?: string[];            // 参与哪些衍生属性计算
  isPrimary: boolean;            // 是否主属性（主属性才可升级分配）
}

interface WorldRuleset {
  version: number;
  effectiveFrom: number;         // 生效的世界时间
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
  endingSelection?: "first_match" | "influence_weighted";  // 结局选择策略；缺省 influence_weighted
}

interface RuleFormulas {
  maxHp: string;        // 表达式，默认 "50 + 5 * constitution"
  maxMp: string;        // 默认 "20 + 3 * intelligence"
  maxStamina: string;   // 默认 "50 + 2 * constitution"
  attack: string;       // 默认 "2 * strength + equipmentAttack"
  defense: string;      // 默认 "constitution + equipmentDefense"
  hitChance: string;    // 默认 "clamp(80 + 0.5 * (attackerAgility - defenderAgility), 20, 98)"
  damage: string;       // 默认 "max(1, floor(attack * skillMultiplier - defense * 0.5))"
  critChance: number;   // 默认 0.05
  critMultiplier: number; // 默认 1.5
  expRequired: string;  // 默认 "100 * level^2"
  levelCap: number;     // 默认 100
}
```

公式表达式使用受限语法（标识符/数字/+-*/^/min/max/clamp/floor），由 formula-registry 解析求值，禁止任意代码执行。

```ts
interface CombatRules {
  turnOrder: "speed" | "initiative_roll" | "alternating";
  actionPointsPerTurn: number;
  allowRetreat: boolean;
  allowSurrender: boolean;
  deathEnabled: boolean;          // 默认致死规则，可由本场战斗模式覆盖
  lootRules: "auto" | "manual" | "prompt";
}
interface TimeRules {
  startWorldTime: number;
  minutesPerTurnBase: number;     // 基础行动耗时
  dayNightCycle: boolean;
  scheduledEvents: ScheduledEventRule[];
  weekly?: WeeklyQuestRules;      // 周任务规则（可选；缺省用 createDefaultWeeklyQuestRules）
}
interface InventoryRules {
  weightLimitEnabled: boolean;
  baseCarryWeight: number;
  stackableByDefault: boolean;
  tradeAtomicityRequired: true;   // 固定为 true，引擎强制
}
interface MemoryRetentionRules {
  sLevelNeverDrop: true;          // 固定 true
  summaryTriggerTurns: number;    // 默认 50
  compressionEnabled: boolean;
  retentionWeights: RetrievalWeights;
}
interface EventLegalityRules {
  aiMayProposeHiddenEvents: boolean;
  aiMayProposeIrreversibleEvents: boolean;
  maxAiProposedEventsPerTurn: number;
}
interface EndingConditionRule {
  endingId: EntityId;
  conditions: RuleCondition[];    // 结构化条件表达式（非任意代码）
}

interface RetrievalWeights {
  relevance: number; importance: number; recency: number; causalRelevance: number; entityMatch: number;
  // 默认 0.30 / 0.25 / 0.20 / 0.15 / 0.10
}
```

### 内容定义

```ts
interface SkillDefinition {
  id: EntityId; name: string; description: string;
  type: "active" | "passive";
  target?: "self" | "ally" | "enemy" | "any";
  trainable?: boolean;            // 作者允许免费逐级训练，旧技能默认关闭
  maxLevel: number;
  cost?: { resource: "mp" | "stamina"; amount: number | string };
  cooldownTurns?: number;
  damageMultiplier?: string;      // 参与伤害公式
  effects?: (RuleEffect & { recipient?: "target" | "self" })[]; // 每项可作用于目标或施法者
  requirements?: RuleCondition[];
}
interface ClassDefinition { id: EntityId; name: string; description: string; primaryAttributes: EntityId[]; growthCurve: Record<string, number> }
interface RaceDefinition { id: EntityId; name: string; description: string; attributeModifiers: Record<string, number>; traits: string[] }
interface LocationDefinition {
  id: EntityId; name: string; description: string;
  type: "town" | "wilderness" | "dungeon" | "interior" | "special";
  regionId?: EntityId;
  dangerLevel: number;            // 0-10
  discoveredByDefault: boolean;
  enterConditions?: RuleCondition[];
  privateScene?: { originId: EntityId; participantIds: EntityId[] }; // 动态场景，玩家离开后清除
}
interface LocationConnection { id: EntityId; fromId: EntityId; toId: EntityId; travelMinutes: number; conditions?: RuleCondition[]; bidirectional: boolean }
interface FactionDefinition { id: EntityId; name: string; description: string; defaultRelation: number; relationsToOtherFactions: Record<EntityId, number> }
interface CurrencyDefinition { id: EntityId; name: string; symbol?: string; exchangeRateToBase: number }
interface ItemDefinition {
  id: EntityId; name: string; category: string; description: string;
  rarity: "common" | "uncommon" | "rare" | "epic" | "legendary" | "unique";
  weight: number; maxStack: number;
  buyPrice?: number; sellPrice?: number; currencyId: EntityId;
  equipSlot?: string;             // 装备位置
  useConditions?: RuleCondition[];
  useEffects?: RuleEffect[];      // 结构化效果
  durabilityMax?: number;
  unique: boolean;
  tradeable: boolean; droppable: boolean; consumable: boolean;
}
interface QuestDefinition {
  id: EntityId; title: string; description: string;
  type: "main" | "side" | "hidden" | "weekly";   // weekly 不进世界文档，由候选池或派生器生成
  repeatable: boolean;
  prerequisites: EntityId[];
  mutuallyExclusiveWith?: EntityId[];
  rewardGiverNpcId?: EntityId;   // 奖励发放者 NPC（可选）：奖励倍率按玩家对他的好感度算
                                 // 缺省回退 relatedCharacters[0]，再缺省不加成（×1.0）
  stages: QuestStageDefinition[];  // 多阶段
  objectives: ObjectiveDefinition[];
  successConditions: RuleCondition[];
  failureConditions: RuleCondition[];
  timeoutTurns?: number;
  rewards: QuestRewards;
  relatedCharacters: EntityId[];
  relatedLocations: EntityId[];
  endingInfluences?: EntityId[];
}
interface EndingDefinition { id: EntityId; name: string; description: string; isGoodEnding: boolean }
interface NpcDefinition { id: EntityId; name: string; description: string; locationId: EntityId; factionId?: EntityId; level?: number; attributeBonus?: Record<EntityId, number> }
interface NarrativeConfig {
  language: string;
  descriptionLength: "short" | "medium" | "long";
  dialogueRatio: number;          // 0-1
  pacing: "slow" | "balanced" | "fast";
  conflictIntensity: "low" | "medium" | "high";
  npcProactivity: number;         // 0-1
  explorationFreedom: number;     // 0-1
  relationshipPace: number;       // 0-1
  freshness: number;              // 0-1
  repetitionSensitivity: "low" | "medium" | "high";
  allowHiddenEvents: boolean;
  allowIrreversibleEvents: boolean;
  npcAgency?: { enabled: boolean; maxNpcActorsPerTurn: number }; // 旧世界缺省关闭；1..3 个当前地点 NPC
}
interface MemoryConfig {
  contextBudget: ContextBudget;
  summaryIntervalTurns: number;
  retrievalTopK: number;
}
interface ContextBudget {
  maxContextTokens: number;
  fixedPrefixRatio: number;   // 0.20
  stateSceneRatio: number;    // 0.15
  recentRatio: number;        // 0.25
  memoryRatio: number;        // 0.30
  outputReserveRatio: number; // 0.10
}
```

### 开局引导（WorldIntro）与周任务候选池

> 可选字段语义：早期存档与自由创建的世界可以没有 `intro` / `weeklyQuestPool` / `ruleset.time.weekly`，
> 缺省即「无开场旁白、无教程」+「周任务走自动派生兜底」。`validateWorld` 对这些字段只做可选校验（warning），
> 不因缺失而报 error；导入导出不裁剪未知字段。

```ts
interface WorldIntro {
  openingNarration: string;        // 开场旁白（新游戏注入叙事流第一条；空串 = 无开场）
  openingTitle?: string;           // 开场 sceneTitle
  tutorialSteps: TutorialStep[];   // 分步教程（空数组 = 无教程）
}
interface TutorialStep {
  id: string;                      // 稳定 ID：本地进度按此对齐，改文案不丢进度
  title: string;
  text: string;                    // 引导文案（说清「看哪里、做什么」）
  highlight: TutorialHighlight;    // 本步指引的 UI 区域
  completeWhen: TutorialCompletion;
  nextHint?: string;               // 完成后的过渡提示
}
type TutorialHighlight =
  | "goal-card" | "suggested-actions" | "action-panel"
  | "stream" | "quest-link" | "topbar-goal" | "none";

type TutorialCompletion =
  | { kind: "event"; eventType: string; targetId?: EntityId }
  //   命中指定事件类型；targetId 兼容匹配 payload.toLocationId / characterId / questId / event.targetIds
  | { kind: "questAccepted"; questId?: EntityId }          // 便捷别名：QUEST_ACCEPTED
  | { kind: "objectiveCompleted"; questId: EntityId; objectiveId: string }
  //   指定任务的指定目标达成（current >= required 或 completed）
  | { kind: "manual" };                                     // 仅玩家点「下一步」完成

interface WeeklyQuestTemplate {
  id: EntityId;                    // 模板 ID：抽取去重与生成 questId 的稳定锚点（不得用 uuid）
  title: string;
  description: string;
  objectives: ObjectiveDefinition[];
  stages?: QuestStageDefinition[];          // 缺省单阶段，objectives 平铺
  successConditions?: RuleCondition[];      // 缺省 [{ kind:"questObjectivesCompleted", questId: 自身实例 id }]
  failureConditions?: RuleCondition[];      // 缺省 []（周任务不设失败条件，到期走「作废不惩罚」）
  rewards: QuestRewards;
  relatedCharacters?: EntityId[];
  relatedLocations?: EntityId[];
  endingInfluences?: EntityId[];            // 完成时参与结局加权
}
interface WeeklyQuestRules {
  enabled: boolean;                 // 默认 true
  periodDays: number;               // 周期长度（游戏日），默认 7
  questsPerWeek: number;            // 每周生成条数，默认 3
  autoDeriveWhenPoolEmpty: boolean; // 候选池为空时自动派生兜底，默认 true
  derivedEndingInfluence: boolean;  // 派生兜底任务也参与结局加权，默认 true
}
```

**周任务的确定性约束**（违反会破坏事件溯源重放）：

| 约束 | 原因 |
| --- | --- |
| 抽取用纯整数哈希（FNV-1a），**禁止 `Math.random`** | 同 world + 同 weekIndex 必须完全可复现 |
| 动态定义内联进 `QuestState.weeklyDefinition` 并随 `WEEKLY_QUEST_ASSIGNED` 载荷固化 | `SerializedGameState` **不含 world**，快照恢复时 `world.quests` 里的动态定义会丢失 |
| `successConditions` **不得为空** | 引擎 `every([]) === true`，空成功条件 = 任务生成即完成 |
| 周任务**生成即 `active`** | `QUEST_TRANSITIONS.available` 只允许 → `active`/`locked`；落 `available` 会导致到期作废违反状态机 |
| 到期作废落 `active → abandoned` + `WEEKLY_QUEST_EXPIRED` | 状态机合法终态，零迁移；不产出惩罚事件，结局与 `questCount` 只认 `completed` |
| 周任务**不设 `timeoutTurns`** | 过期走 `expiresAtWorldTime`，避免被 `checkQuestTimeouts` 误伤 |

## 4. 角色状态（CharacterState）

```ts
interface CharacterState {
  id: EntityId;
  worldId: WorldId;
  timelineId: TimelineId;
  kind: "player" | "npc";
  name: string;
  description: string;
  avatar?: string;
  classId?: EntityId;
  raceId?: EntityId;
  level: number;
  experience: number;
  baseAttributes: Record<EntityId, number>;      // 基础值
  equipmentBonuses: Record<EntityId, number>;    // 装备加成
  temporaryBonuses: Record<EntityId, number>;    // 临时效果加成
  finalAttributes: Record<EntityId, number>;     // 由 attribute-calculator 计算
  hp: number; maxHp: number;
  mp: number; maxMp: number;
  stamina: number; maxStamina: number;
  skills: CharacterSkill[];
  actionCount?: number;                         // 本人已完成行动数，技能冷却使用
  equipment: Record<string, ItemInstanceId | null>; // 按 equipSlot
  inventory: InventorySlot[];
  statusEffects: StatusEffectInstance[];
  currencies: Record<EntityId, number>;
  factionReputations: Record<EntityId, number>;
  relationships: Record<EntityId, RelationshipState>;
  knowledge: KnowledgeRecord[];                  // NPC 认知（玩家可为空）
  locationId: EntityId;
  actionState: "idle" | "traveling" | "in_combat" | "incapacitated" | "dead";
  alive: boolean;
  deathInfo?: { cause: string; occurredAt: number; eventId: EventId };
  schedule?: NpcScheduleEntry[];                 // NPC 日程
  updatedAt: number;
}

interface CharacterSkill { skillId: EntityId; level: number; cooldownUntilTurn?: number; cooldownUntilAction?: number }
interface InventorySlot { itemId: EntityId; instanceId?: ItemInstanceId; quantity: number; durability?: number }
type ItemInstanceId = string;
interface StatusEffectInstance { effectId: string; sourceEventId: EventId; remainingTurns?: number; magnitude?: number; attributeBonuses?: Array<{ attribute: string; amount: number }>; skipNextActionTick?: boolean }
interface RelationshipState {
  dimensions: { trust: number; hostility: number; respect: number; affection: number };
  favorability?: number;         // 好感度 -100..100，独立于 dimensions；缺省（旧存档）视为 0
  updatedAt: number; sourceEventIds: EventId[];
}
// ⚠️ 关系是**非对称**的：subjectId 持有对 targetId 的看法。
// 「NPC 好感度」= npc.relationships[playerId].favorability，即 **NPC 对玩家的好感**，决定他给玩家多少好处。
interface KnowledgeRecord {
  factId: string;                // 世界事实标识（秘密/事件/信息）
  sourceEventId: EventId;        // 知识来源可追溯
  knowledgeKind: "certain" | "belief" | "rumor" | "speculation";
  learnedAt: number;
}
interface NpcScheduleEntry { worldTimeStart: number; locationId: EntityId; activity?: string }
```

NPC 知识遵循信息可达性：NPC 只能通过 `NPC_LEARNED_FACT` 事件（见证、被告知、传闻传播规则）获得知识；`KnowledgeRecord.sourceEventId` 必须存在。

## 5. 任务状态（QuestState）

```ts
type QuestStatus = "locked" | "available" | "active" | "completed" | "failed" | "abandoned";
type QuestType = "main" | "side" | "hidden" | "weekly";   // weekly = 周任务

interface QuestState {
  id: EntityId;
  definitionId: EntityId;
  worldId: WorldId;
  timelineId: TimelineId;
  title: string;
  type: "main" | "side" | "hidden" | "weekly";
  status: QuestStatus;
  stage: number;                 // 当前阶段索引
  objectives: ObjectiveProgress[];
  createdAt: number;             // wall-clock
  updatedAt: number;
  completedAt?: number;
  history: QuestHistoryEntry[];  // 状态变迁记录
  relatedCharacters: EntityId[];
  relatedLocations: EntityId[];
  repeatCount: number;
  rewardsClaimed: boolean;
  acceptedAtTurn?: number;       // 普通任务接受后的探索行动数
  expiresAtTurn?: number;        // 用满额度后，下一次探索行动前结算
  weekIndex?: number;            // 周任务：所属周序号（0 起）；非周任务无此字段
  expiresAtWorldTime?: number;   // 周任务：到期世界时间（分钟）；到点即作废（不惩罚）
  weeklyDefinition?: QuestDefinition;  // 周任务：动态定义快照（不在 world.quests，随事件载荷固化）
}
interface ObjectiveProgress {
  objectiveId: string; description: string;
  type: "kill" | "collect" | "talk" | "reach" | "custom";
  targetId?: EntityId; required: number; current: number;
  completed: boolean; dynamicRule?: RuleCondition;  // 动态目标
}
interface QuestHistoryEntry {
  from: QuestStatus | null; to: QuestStatus; at: number; eventId: EventId; note?: string;
  fromStage?: number; toStage?: number;   // 仅 QUEST_STAGE_CHANGED 记录：阶段推进的真实跨度
}
```

任务状态机：`locked →(前置满足) available →(接受) active →(成功条件) completed / (失败条件|超时) failed →(主动放弃) abandoned`。状态只能由 quest-engine 依据事件推进，AI 叙述不能直接改状态。

**周任务的生命周期**与上面略有不同（见第 3 章「周任务的确定性约束」）：

- 由 `WEEKLY_QUEST_ASSIGNED` 事件**直接生成为 `active`**（免接取；落 `available` 会让到期作废违反状态机）。
- 到期由 `WEEKLY_QUEST_EXPIRED` 归约为 `active → abandoned`，`history.note = "weekly_expired｜周任务到期作废（不惩罚）"`。
  「不惩罚」三重保证：不产出惩罚事件、结局与 `questCount` 统计只认 `completed`、不触碰 `QUEST_FAILED` 语义。
- 玩家主动放弃（`QUEST_ABANDONED`）与到期作废（`WEEKLY_QUEST_EXPIRED`）靠**事件类型**与 `history.note` 区分。

**`RuleCondition` 新增 kind**（用于周任务成功条件与结局条件；见 `src/types/common.ts`）：

```ts
| { kind: "questObjectivesCompleted"; questId: EntityId }
//   任务目标全部完成（周任务默认成功条件；空目标恒为未完成，防「生成即完成」）
| { kind: "questCount";
    questType?: "main" | "side" | "hidden" | "weekly" | "any";
    status?: "locked" | "available" | "active" | "completed" | "failed" | "abandoned" | "any";
    op: ">=" | "<=" | ">" | "<" | "=="; value: number }
//   统计满足类型/状态的任务数量。周任务完成度由此进入结局条件：
//   { kind: "questCount", questType: "weekly", status: "completed", op: ">=", value: 5 }
| { kind: "weeklyStreak"; op: ">=" | "<=" | ">" | "<" | "=="; value: number }
//   连续「有完成周任务」的周数（自当前周向前计）
```

**结局选择策略**（`ruleset.endingSelection`）：

| 取值 | 行为 |
| --- | --- |
| `first_match` | 候选结局中**声明顺序最早**者（即改造前的旧行为） |
| `influence_weighted`（缺省） | `endingInfluenceScore` 最大者；同分取声明顺序最早者 |

`endingInfluenceScore(state, endingId)`：遍历已完成任务，其 `QuestDefinition.endingInfluences` 包含该结局则累加权重
`ENDING_INFLUENCE_WEIGHTS = { main: 3, side: 2, hidden: 2, weekly: 1 }`。
**向后兼容不变量**：无任何 `endingInfluences` 命中时所有 score = 0，tie-break = 声明顺序，与 `first_match` **逐位一致**。

### 好感度、信任度与奖励倍率

> **两者是独立的数值，互不写入**：
> **信任** `dimensions.trust` 靠「做事」，**好感** `RelationshipState.favorability` 靠「相处」。
> 好感度决定奖励比例；信任度是剧情/条件求值的关系维度。

| 数值 | 存储 | 升降来源 | 语义 |
| --- | --- | --- | --- |
| 信任 `trust` | `RelationshipState.dimensions.trust`（现有维度） | 规则确定性 | 靠做事：完成任务大幅涨，对话小幅涨且有天花板 |
| 好感 `favorability` | `RelationshipState.favorability`（独立新字段） | AI 对话专用输出字段 `favorDelta` | 靠相处：决定奖励比例 |

**信任度规则**（`src/modules/relations/favorability.ts` 常量）：

| 来源 | delta | 限制 |
| --- | --- | --- |
| 完成任务（`QUEST_COMPLETED` 派生） | `TRUST_PER_QUEST = +15` | 无上限（可到 100） |
| 对话（`talk` 行动） | `TRUST_PER_DIALOGUE = +1` | **`DIALOGUE_TRUST_CEILING = 40`**：`trust >= 40` 时对话不再加 |
| AI 提议 `RELATION_CHANGED` | 沿用既有通道 | 单条 `|delta| <= MAX_RELATION_DELTA = 10`（`proposal-verifier` 强制） |

> 天花板设计不需要额外跟踪字段：直接「对话只能把 trust 抬到 40」，语义即「对话的小幅提升有上限」，再往上必须靠做事。

**好感度档位**（`FAVORABILITY_TIERS`，按 `min` 降序；UI 徽章、NPC 台词、奖励倍率三处共用）：

| 档位 | 区间 | 标签 | 奖励倍率 | 打招呼风格 |
| --- | --- | --- | --- | --- |
| `close` | ≥ 70 | 交心 | ×1.35 | 热情主动，称呼熟稔，会关心你的近况 |
| `warm` | 30 ~ 69 | 熟络 | ×1.15 | 友好，愿意多聊两句 |
| `neutral` | -29 ~ 29 | 平常 | ×1.00 | 礼节性招呼 |
| `distant` | -69 ~ -30 | 疏远 | ×0.85 | 冷淡敷衍，不愿多说 |
| `cold` | ≤ -70 | 冷淡 | ×0.70 | 不理不睬，甚至冷语相向 |

**倍率方向**（好感高 → 玩家得利）：

| 用途 | 公式 |
| --- | --- |
| 任务奖励（经验 / 货币 / 声望） | `round(数值 × rewardMultiplier)` |
| 任务奖励（物品数量） | `max(1, round(quantity × rewardMultiplier))` —— **至少 1，不能吞掉奖励** |
| 交易 · 玩家买入 | `round(buyPrice × quantity × (2 - rewardMultiplier))`（×1.35 → 便宜 35%） |
| 交易 · 玩家卖出 | `round(sellPrice × quantity × rewardMultiplier)` |
| 战利品（货币） | `round(持有货币 × rewardMultiplier)` |
| 战利品（物品数量） | `max(1, round(quantity × rewardMultiplier))` |

**AI 专用输出字段 `favorDelta`**（**不是事件提议**，不走四级权限；由引擎转译成 `FAVORABILITY_CHANGED` 落地）：

```ts
interface AIStoryResponse {
  // ...既有字段...
  favorDelta?: Array<{
    characterId: EntityId;   // NPC 角色 ID（必须引用已存在角色）
    delta: number;           // -10..10，引擎截断；建议小幅（±1~5）
    reason?: string;         // 变化理由（进日志与记忆）
  }>;
}
```

转译落地：同 `characterId` 累加、单条截断到 `±10`、总量 clamp `[-100, 100]`，产出 `FAVORABILITY_CHANGED` 后走
`GameRuntime.submitProposals`（与玩家回合同 `turnId`，**不推进 `turnCount`**）。失败隔离沿用既有硬约束：
落地失败只 warning，**玩家回合与叙事绝不回滚**。

**事件**：

| type | payload 关键字段 | importance |
| --- | --- | --- |
| `FAVORABILITY_CHANGED` | subjectId（NPC）, targetId（玩家）, delta, valueAfter?, reason? | A |
| `CHARACTER_TALKED` | characterId, topic?, **message?**（玩家原话，≤500 字） | C |

## 6. 记忆

```ts
interface MemoryRecord {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  category: string;              // relationship / promise / secret / quest / faction / item / world_fact ...
  subjectIds: EntityId[];
  relatedEntityIds: EntityId[];
  content: string;
  sourceEventIds: EventId[];
  confidence: number;            // 0-1
  importance: number;            // 0-1（连续值，检索权重用）
  importanceLevel: Importance;   // S/A/B/C
  factKind: "certain" | "belief" | "rumor" | "speculation"; // 与角色认知区分
  createdAt: number;
  lastAccessedAt?: number;
  validFrom: number;
  validUntil?: number;
  status: "active" | "superseded" | "disputed";
  supersededBy?: string;         // 新记忆 ID
  tags: string[];
  embedding?: number[];          // 用户启用 embeddings 后可选；向量保存在本地数据库/存档
  embeddingModelName?: string;   // 仅与相同模型名的查询向量混合检索
}
interface SummaryRecord {
  id: string; worldId: WorldId; timelineId: TimelineId;
  fromSeq: number; toSeq: number; turnRange: [TurnId, TurnId];
  content: string;
  keyFacts: string[];            // 摘要中的关键事实（必须已存在于 L2/L3）
  createdAt: number;
  sourceEventIds: EventId[];     // 可恢复性保证
}
interface RecentContext {
  worldId: WorldId; timelineId: TimelineId;
  lastTurns: Array<{ turnId: TurnId; narrationSummary: string; playerAction: string; eventIds: EventId[] }>;
  currentScene: { locationId: EntityId; npcIds: EntityId[]; mood?: string };
  unresolvedQuestions: string[];
  lastNarrativeStyle: { mode: string; openingPattern?: string; sensoryNotes?: string[] };
  updatedAt: number;
}
```

## 7. AI 配置与请求日志

```ts
interface AiConfig {
  id: EntityId;
  worldId?: WorldId;             // 世界级配置或全局默认
  providerName: string;
  apiBaseUrl: string;
  apiKey?: string;               // 仅当用户选择本地保存时才非空；导出时剔除
  apiKeyStorage: "memory" | "local";
  modelName: string;
  requestTimeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  topP: number;
  reasoningEffort?: "low" | "medium" | "high";
  taskModels?: Partial<Record<AiTask, string>>; // 留空沿用 modelName，共享供应商/地址/密钥
  taskReasoningEffort?: Partial<Record<AiTask, "low" | "medium" | "high" | "provider-default">>;
  memoryAutoManagement?: boolean;
  aiEmbeddings?: boolean;        // 仅显式启用后调用配置的兼容 embeddings 接口
  aiSummaries?: boolean;         // 仅显式启用后用聊天模型生成定期摘要
  streaming: boolean;
  jsonMode: boolean;
  customHeaders: Record<string, string>;   // 导出时剔除 Authorization 类
  extraParams: Record<string, unknown>;
  modelProfile: ModelProfile;
  cacheConfig: ProviderCacheConfig;
  narrativeMode?: "split" | "combined";   // 2026-10-20 新增：缺省（旧配置）= split
  createdAt: number; updatedAt: number;
}
type AiTask = "narration" | "dialogue" | "interaction" | "memory" | "npcAgency" | "summary" | "embedding" | "worldGen" | "trade";
interface ModelProfile {
  id: string; providerId: string; modelName: string;
  contextWindow?: number; maxOutputTokens?: number;
  supportsJsonMode: boolean;
  supportsPromptCaching: boolean | "unknown";
  supportsStreaming: boolean;
  inputPrice?: number; outputPrice?: number; cachedInputPrice?: number; // 每 1K tokens，未填=未知
  currency: string;              // 价格货币单位，默认 "USD"
}
interface ProviderCacheConfig {
  supportsCaching: boolean | "unknown";
  minCacheableTokens?: number;
  cacheTtlSeconds?: number;
  cacheParams?: Record<string, unknown>;   // 供应商特定参数透传
}
interface RequestLog {
  id: string; requestId: string;
  worldId: WorldId; timelineId: TimelineId; turnId?: TurnId;
  providerId: string; modelName: string; promptVersion: string;
  channel?: "narration" | "dialogue" | "interaction" | "combined" | "world-gen" | "trade" | "memory" | "npc-agency" | "summary" | "embedding"; // 旧记录无此字段=未知
  promptTokens?: number; completionTokens?: number;
  cachedReadTokens?: number; cachedWriteTokens?: number;  // undefined=供应商未提供=未知
  durationMs: number;
  status: "success" | "error" | "aborted" | "timeout";
  errorType?: string; errorMessageSanitized?: string;
  retryCount: number;
  estimatedCost?: { input?: number; cachedInput?: number; output?: number; currency: string; known: boolean };
  qualityScore?: QualityScore;
  createdAt: number;
}
```

## 8. 存档与时间线

```ts
interface TimelineMeta {
  id: TimelineId; worldId: WorldId;
  parentTimelineId?: TimelineId;
  branchFromSeq?: number;        // 从父时间线哪个 seq 分叉
  branchReason?: "rollback" | "manual" | "import";
  createdAt: number;
  label?: string;
}
interface Snapshot {
  id: string; worldId: WorldId; timelineId: TimelineId;
  seq: number;                   // 已应用到的最后事件 seq
  turnCount: number;
  rulesetVersion: number;
  memoryIndexVersion: number;
  state: SerializedGameState;    // 权威状态全量序列化
  checksum: string;              // SHA-256（Web Crypto）
  createdAt: number;
  trigger: "periodic" | "quest_major" | "character_death" | "ruleset_change" | "faction_change" | "manual";
}
interface SerializedGameState {
  characters: CharacterState[]; quests: QuestState[];
  items: ItemInstance[]; locations: LocationRuntime[];
  worldTime: number; turnCount: number; lastEventSeq: number; rulesetVersion: number;
  factionRelations: Record<EntityId, number>; promises: PromiseRecord[];
  pendingLoot?: LootDrop[];       // 确认/手动拾取的剩余奖励
  combatSession?: CombatState; combatRandomState?: number;
  currentEndingId?: EntityId;     // 已触发结局（ENDING_TRIGGERED 归约结果）
  weeklyWeekIndex?: number;       // 最近一次刷新周任务的周序号（幂等标记；缺省 = 尚未刷新）
}
interface PromiseRecord { id: string; npcId: EntityId; description: string; madeAt: number; dueBy?: number; status: "pending" | "fulfilled" | "broken"; sourceEventId: EventId }
interface SaveSlot {
  id: string; worldId: WorldId; timelineId: TimelineId;
  slotType: "auto" | "manual"; name: string;
  turnCount: number; currentLocationId?: EntityId; currentQuestIds: EntityId[];
  lastPlayedAt: number; createdAt: number; sizeBytes?: number;
  integrity: "ok" | "suspect" | "corrupt"; lastCheckedAt?: number;
}
```

### 导出文件格式（SaveFile）

```ts
interface SaveFile {
  formatVersion: number;         // 当前 3；可迁移 v1/v2
  exportedAt: number;
  meta: { engineVersion: string; slotName?: string; turnCount: number };
  world: WorldDefinition;
  timelines: TimelineMeta[];
  activeTimelineId: TimelineId;
  events: GameEvent[];           // 全量（大存档导入端分块解析）
  memories: MemoryRecord[];
  summaries: SummaryRecord[];
  snapshots: Snapshot[];
  narrativeHistory: NarrativeEntry[];
  gameState: SerializedGameState;
  pluginData?: Record<string, { dataSchemaVersion: number; values: Record<string, unknown> }>; // 按插件 saveData 策略处理
  checksum: string;              // 对以上内容的 SHA-256
}
interface NarrativeEntry {
  id: string; worldId: WorldId; timelineId: TimelineId; turnId: TurnId; seq: number;
  sceneTitle?: string; narration: string;
  dialogue: Array<{ characterId: EntityId; text: string; emotion?: string }>;
  eventIds: EventId[];
  eventTypes?: string[];          // 2026-10-20 新增（可选）：与 eventIds 同序，供重复/停滞检测
  qualityScore?: QualityScore; createdAt: number;
  suggestedChoices?: Array<{       // AI 建议的下一步选项（仅 UI 建议，不是已发生事实；最多 4 条）
    id: string; text: string; actionType: string;
    parameters: Record<string, unknown>; targetIds: EntityId[];
  }>;
}

interface AiProposalRecord {       // AI 提议事件（confirm 级：待玩家确认才落地）
  id: string;                      // 去重键 `prop-${turnId}-${index}-${hash8}`
  worldId: WorldId; timelineId: TimelineId; turnId: TurnId;
  batchActionId: ActionId;         // 该回合自动批的幂等键 `ai-prop-${turnId}`
  index: number;                   // AI 返回 proposedEvents 中的下标
  event: ProposedEvent;
  tier: "confirm";                 // 本仓库只存 confirm；auto/conditional 直接落地不入库
  confirmPrompt: string;           // 确认卡片文案
  status: "pending" | "landed" | "rejected" | "stale";
  createdAt: number; resolvedAt?: number;
}
```

导出排除：API Key、Authorization 类自定义头、requestLogs（默认不含，可选诊断包单独导出且脱敏）。

### 引导派生类型（**不入存档**）

> `GuidanceGoal` / `RecommendedAction` 由 `src/modules/guidance/` 的**纯函数**从权威状态推导得出，
> 属 UI 派生层：不进 GameState、不入快照、不参与事件溯源。刷新页面重算即可，无需持久化。

```ts
type GoalKind = "objective" | "wrap_up" | "explore" | "ending";

interface GuidanceGoal {
  kind: GoalKind;
  questId: EntityId | null;        // 来源任务（explore / ending 时为 null）
  questTitle: string;
  questType: QuestType | null;     // chip 配色：main→accent，weekly→info，side→默认
  stageIndex: number;
  stageTitle: string;
  objective: ObjectiveProgress | null;  // 当前阶段第一个未完成 objective
  summary: string;                 // 顶栏 chip 短摘要，建议 ≤ 20 字
  detail: string;
  targetLocationId: EntityId | null;
  targetCharacterId: EntityId | null;
  progress: number;                // 当前阶段 objectives 完成比例 0..1
  actionableHere: boolean;         // 目标是否在当前地点或相邻地点
}

interface RecommendedAction {
  id: string;                      // `${actionType}:${targetIds.join(",")}:${JSON.stringify(parameters)}:${source}`
  label: string;                   // 「前往旧灯塔」「与雾祷者·伊兰交谈」
  actionType: string;
  parameters: Record<string, unknown>;
  targetIds: EntityId[];           // **只能放角色/地点 id**（action-validator 会拒绝其它 id）；
                                   // 任务 id 等必须走 parameters
  priority: number;                // 1 最高（AI 建议占 0）
  reason: string;
  steps: RecommendedStep[];        // 两段式：目标不在当前地点时的前置路径
  source: "goal" | "quest_available" | "context" | "ai";
}
```

推导优先级：`objective` → `wrap_up` → `explore`；任务排序 **main(0) > weekly(1) > side(2)**，`hidden` 永不进入指引。
**取「当前阶段的目标」必须回查 `QuestDefinition.stages[quest.stage]` 按 `objectiveId` 对齐**——
`QuestState.objectives` 是扁平合并表（`stages[*].objectives` + 任务级 `objectives` 去重），不带阶段归属。

## 9. 插件类型

```ts
type PluginPermission =
  | "actionType:register" | "eventType:register" | "formula:override"
  | "questCondition:register" | "narrativeHook:register" | "memoryExtractor:register"
  | "aiProvider:register" | "uiPanel:register" | "worldTemplate:register"
  | "debugTab:register" | "saveMigrator:register"
  | "memory:read" | "memory:write" | "ai:invoke" | "storage:namespaced";

type PluginExtensionPointKind =
  | "actionType" | "eventType" | "formula" | "questCondition" | "narrativeHook"
  | "memoryExtractor" | "aiProvider" | "uiPanel" | "worldTemplate" | "debugTab" | "saveMigrator";

interface PluginManifest {
  id: string;                    // 全局唯一，如 "worldloom.example.rule-pack"
  name: string;
  version: string;               // semver
  engineRange: string;           // 如 ">=0.1.0 <1.0.0"
  schemaVersion: number;
  entry: string;                 // 内置模块 ID（"builtin:..."）或外链 .js URL
  permissions: PluginPermission[];
  extensionPoints: Array<{ kind: PluginExtensionPointKind; target: string }>;
  saveData: "included" | "excluded" | "redacted";
  dependencies?: Record<string, string>;  // pluginId -> semver range
  conflicts?: string[];
  description?: string;
  author?: string;
  homepage?: string;
}

interface PluginInstance {         // 运行态记录（plugins 仓库）
  id: string;                      // = manifest.id
  manifest: PluginManifest;
  status: "installed" | "enabled" | "disabled" | "isolated" | "error";
  grantedPermissions: PluginPermission[];
  installedAt: number;
  updatedAt: number;
  errorInfo?: { message: string; at: number; failures: number };
  source: "builtin" | "external";
  executionMode?: "sandbox" | "trusted-main"; // 旧外链插件缺省按 sandbox 处理
  trustedApproval?: { entry: string; version: string; approvedAt: number };
}

interface PluginDataRecord {
  id: string; pluginId: string; key: string;
  worldId?: WorldId;              // 缺省表示旧版全局数据，仅手动复制到目标世界
  dataSchemaVersion?: number;
  value: unknown;
  updatedAt: number;
}

interface PluginApi {
  readonly pluginId: string;
  registerActionType(def: ActionTypeDefinition): Disposable;
  registerEventType(def: EventTypeDefinition): Disposable;
  registerFormula(def: FormulaDefinition): Disposable;
  registerQuestCondition(def: QuestConditionDefinition): Disposable;
  registerNarrativeHook(def: NarrativeHookDefinition): Disposable;
  registerMemoryExtractor(def: MemoryExtractorDefinition): Disposable;
  registerAiProvider(def: AiProviderDefinition): Disposable;
  registerUiPanel(def: UiPanelDefinition): Disposable;
  registerWorldTemplate(def: WorldTemplateDefinition): Disposable;
  registerDebugTab(def: DebugTabDefinition): Disposable;
  registerSaveMigrator(def: SaveMigratorDefinition): Disposable;
  storage: PluginStorage;         // 命名空间化，随存档保存
  log: PluginLogger;
  hasPermission(p: PluginPermission): boolean;
}
```

关键扩展点契约：

```ts
interface ActionTypeDefinition {
  type: string; label: string; description: string;
  parameterSchema: JsonSchema;                 // 自研 schema 校验
  execute(input: ActionExecuteInput, ctx: ActionExecuteContext): ProposedEvent[];
}
interface ActionExecuteInput { actorId: EntityId; targetIds: EntityId[]; parameters: Record<string, unknown>; }
interface ActionExecuteContext {
  worldId: WorldId; timelineId: TimelineId; rulesetVersion: number;
  random: RandomSource; readState: StateReader;
}
interface EventTypeDefinition { type: string; payloadSchema: JsonSchema; importance: Importance; description: string }
interface FormulaDefinition { name: string; expression: string; overrideBuiltin: boolean }
interface QuestConditionDefinition { id: string; evaluate(input: ConditionInput, ctx: StateReader): boolean }
interface NarrativeHookDefinition { id: string; phase: "before_generate" | "after_generate" | "on_repetition"; handler: NarrativeHookHandler }
interface MemoryExtractorDefinition { id: string; extract(events: GameEvent[], ctx: StateReader): MemoryRecord[] }
interface AiProviderDefinition { id: string; createAdapter(config: AiConfig): AiProviderAdapter }
interface UiPanelDefinition { id: string; title: string; location: "game-right" | "character" | "debug" | "settings"; componentKey: string }
interface WorldTemplateDefinition { id: string; template: WorldTemplate }
interface DebugTabDefinition { id: string; title: string; componentKey: string }
interface SaveMigratorDefinition { id: string; fromVersion: number; toVersion: number; migrate(save: unknown): unknown }
```

`JsonSchema` 为自研最小子集（type/properties/required/items/enum/minimum/maximum/additionalProperties），由 `schema-validator` 实现，不引入 ajv。

## 10. IndexedDB Schema（19 仓库）

数据库名 `worldloom`，版本常量在 `db/schema.ts`。升级只允许向前迁移（migration-manager）。

| store | keyPath | 索引 | 说明 |
| --- | --- | --- | --- |
| `worlds` | id | updatedAt | 世界定义 |
| `timelines` | id | worldId | 时间线元数据 |
| `gameStates` | id | worldId, timelineId | 当前权威状态头（指向 lastEventSeq 与快照） |
| `saveSlots` | id | worldId, slotType, lastPlayedAt | 存档槽元数据（自动/手动，删除需确认） |
| `characters` | [worldId, timelineId, id] | worldId, timelineId, worldId+timelineId, id, locationId, alive | 角色/NPC 状态 |
| `locations` | [worldId, timelineId, id] | worldId, timelineId, worldId+timelineId, id, locationId | 地点运行时状态（已发现、已发生事件） |
| `items` | [worldId, timelineId, id] | worldId, timelineId, worldId+timelineId, id, ownerId, itemId | 物品实例（背包/装备/地面） |
| `quests` | [worldId, timelineId, id] | worldId, timelineId, worldId+timelineId, id, status | 任务状态 |
| `events` | id | timelineId+seq（唯一）, timelineId+type, actorId, worldId | 事件日志（增量追加） |
| `memories` | id | timelineId+status, timelineId+category, importanceLevel | 结构化记忆 |
| `summaries` | id | timelineId+fromSeq | 摘要 |
| `snapshots` | id | timelineId+seq | 快照 |
| `aiConfigs` | id | worldId | AI 配置（含可选本地密钥） |
| `requestLogs` | id | worldId+createdAt, timelineId | 请求日志 |
| `narrativeHistory` | id | timelineId+seq | 叙事历史 |
| `aiProposals` | id | worldId, timelineId, turnId, status | AI 提议事件（confirm 级待确认项） |
| `schemaVersions` | id（常量键） | — | 已应用的迁移记录 |
| `plugins` | id | status | 插件运行态 |
| `pluginData` | id（`[worldId, pluginId, key]` 的 JSON 编码；旧全局键保留） | pluginId, worldId, worldId+pluginId | 按世界隔离的插件数据；旧全局数据需显式复制 |

约束：

- 每次只读所需数据；禁止把数千轮事件装进单个大 JSON 对象整体读写。
- `events` 为唯一允许 append 的权威日志；`gameStates` 只存"头信息"（lastEventSeq、activeSnapshotId、turnCount、worldTime 缓存），完整状态由 snapshot+events 重建或由 transaction-engine 增量维护的 characters/quests/items 等仓库提供。
- 多标签并发：用 `indexed-db` 封装监听 `versionchange` 与 `blocked` 事件并提示用户。

## 11. 版本与迁移

- `schemaVersion`（全局，schemaVersions 仓库记录）：数据库结构版本，升级只向前；当前 IndexedDB 版本为 6。v3→v4 新增世界级插件数据命名空间，旧全局数据可显式复制。v4→v5 移除空的 `relationships` 仓库。v5→v6 在同一事务中迁移四类实体缓存主键。打开旧时间线时，完整的权威日志可补齐此前被其他时间线覆盖的缓存。
- `formatVersion`（SaveFile）：导出格式版本，实体缓存主键迁移后仍为 4。
- 世界数据 `schemaVersion`：世界定义结构版本，导入旧版本世界走 world-serializer 的迁移链。
- 规则集 `version`：游戏内规则版本，变更产生 RULESET_CHANGED 事件；历史事件保留其发生时段的 rulesetVersion。
- 所有迁移函数登记在 migration-manager，测试覆盖"升级不丢数据、迁移失败可恢复"。
