/**
 * 角色状态：玩家与 NPC 的运行时权威状态。
 */

import type { EntityId, EventId, Importance, TimelineId, WorldId } from "./common";

export type CharacterKind = "player" | "npc";
export type ActionState = "idle" | "traveling" | "in_combat" | "incapacitated" | "dead";
export type KnowledgeKind = "certain" | "belief" | "rumor" | "speculation";

export interface CharacterSkill {
  skillId: EntityId;
  level: number;
  cooldownUntilTurn?: number;
  /** 本人成功行动计数达到该值时可再次施放；旧 turnCount 冷却不再沿用。 */
  cooldownUntilAction?: number;
}

export interface InventorySlot {
  itemId: EntityId;
  instanceId?: string;
  quantity: number;
  durability?: number;
}

export interface StatusEffectInstance {
  effectId: string;
  sourceEventId: EventId;
  remainingTurns?: number;
  magnitude?: number;
  attributeBonuses?: Array<{ attribute: string; amount: number }>;
  /** 自身本次施加的效果不在本次行动结束时缩短。 */
  skipNextActionTick?: boolean;
}

export interface RelationshipDimensions {
  trust: number;
  hostility: number;
  respect: number;
  affection: number;
}

/** 角色个性提示词字段（见 CharacterState.personality 注释前先读这里） */
export interface RelationshipState {
  dimensions: RelationshipDimensions;
  /**
   * 好感度（-100..100）：**独立于 dimensions**，由 AI 对话专用输出字段 `favorDelta` 驱动。
   * 缺省（旧存档）视为 0。
   *
   * 方向：`RelationshipState` 非对称，「NPC 好感度」= `npc.relationships[playerId].favorability`，
   * 即 **NPC 对玩家的好感**，决定他给玩家多少好处。
   * 与 `trust` 分工：信任靠「做事」（完成任务大幅涨），好感靠「相处」（对话小幅浮动）。
   * 档位与奖励倍率定义见 `modules/relations/favorability`。
   */
  favorability?: number;
  updatedAt: number;
  sourceEventIds: EventId[];
}

/** NPC 认知记录：知识来源必须可追溯 */
export interface KnowledgeRecord {
  factId: string;
  sourceEventId: EventId;
  knowledgeKind: KnowledgeKind;
  learnedAt: number;
}

export interface NpcScheduleEntry {
  worldTimeStart: number;
  locationId: EntityId;
  activity?: string;
}

export interface CharacterState {
  id: EntityId;
  worldId: WorldId;
  timelineId: TimelineId;
  kind: CharacterKind;
  name: string;
  description: string;
  /**
   * 个性提示词（≤200 字）：说话风格 / 价值观 / 忌讳。随角色状态持久化，
   * 进提示词的【在场角色】与【队伍】；名册角色开局从 `NpcDefinition.personality` 复制。
   */
  personality?: string;
  /** 对白提示/语气暗示（进提示词声音卡，让 NPC 口吻更生动准确） */
  dialogueHints?: string[];
  avatar?: string;
  classId?: EntityId;
  raceId?: EntityId;
  level: number;
  experience: number;
  /** 未分配的自由属性点（每升一级获得 3 点） */
  unspentAttributePoints?: number;
  /** 未分配的专精天赋点（每升一级获得 1 点） */
  unspentTalentPoints?: number;
  /** 已激活的专精天赋 ID 列表 */
  talents?: string[];
  /** 基础值（升级分配） */
  baseAttributes: Record<EntityId, number>;
  /** 装备加成 */
  equipmentBonuses: Record<EntityId, number>;
  /** 临时效果加成 */
  temporaryBonuses: Record<EntityId, number>;
  /** 最终属性（attribute-calculator 计算，禁止重复叠加） */
  finalAttributes: Record<EntityId, number>;
  hp: number;
  maxHp: number;
  mp: number;
  maxMp: number;
  stamina: number;
  maxStamina: number;
  skills: CharacterSkill[];
  /** 本人成功行动次数；AI 提议、学习与开战不推进。旧角色缺省为 0。 */
  actionCount?: number;
  /** 按 equipSlot 索引 */
  equipment: Record<string, string | null>;
  inventory: InventorySlot[];
  statusEffects: StatusEffectInstance[];
  currencies: Record<EntityId, number>;
  factionReputations: Record<EntityId, number>;
  /** 战斗站位倾向（前排近战/后排远程或法系，缺省为 front） */
  combatPosition?: "front" | "back";
  /** VIP 巡逻/经商路线（地点 ID 列表，自律演化引擎据此沿线位移） */
  patrolRoute?: EntityId[];
  /** key = 对方角色 ID */
  relationships: Record<EntityId, RelationshipState>;
  knowledge: KnowledgeRecord[];
  locationId: EntityId;
  actionState: ActionState;
  alive: boolean;
  deathInfo?: { cause: string; occurredAt: number; eventId: EventId };
  schedule?: NpcScheduleEntry[];
  updatedAt: number;
}

export interface ItemAffix {
  id: string;
  name: string;
  type: "prefix" | "suffix";
  stat: string;
  value: number;
}

/** 物品实例（背包/装备/地面掉落共用） */
export interface ItemInstance {
  id: string;
  itemId: EntityId;
  worldId: WorldId;
  timelineId: TimelineId;
  /** 持有者角色 ID，null = 地面上/容器中 */
  ownerId: EntityId | null;
  containerId?: EntityId;
  locationId?: EntityId;
  quantity: number;
  durability?: number;
  maxDurability?: number;
  /** 随机前缀与后缀词缀 */
  affixes?: ItemAffix[];
  /** 来源事件（可追溯） */
  sourceEventId: EventId;
  acquiredAt: number;
  history: Array<{ eventId: EventId; note: string; at: number }>;
}

/** 地点运行时状态 */
export interface LocationRuntime {
  id: EntityId;
  worldId: WorldId;
  timelineId: TimelineId;
  locationId: EntityId;
  discovered: boolean;
  visitedCount: number;
  lastVisitedAt?: number;
  occurredEventIds: EventId[];
  status?: "normal" | "quarantined" | "besieged" | "prosperous" | "ruins";
  priceMultiplier?: number;
  travelTimeMultiplier?: number;
  activeRumors?: string[];
  depletedPoiIds?: string[];
}

export interface PromiseRecord {
  id: string;
  npcId: EntityId;
  description: string;
  madeAt: number;
  dueBy?: number;
  status: "pending" | "fulfilled" | "broken";
  sourceEventId: EventId;
  importance: Importance;
  /** 事成后交付的报酬（交易约定用）：金币与物品，完成时由引擎发放 */
  rewardGold?: number;
  rewardItems?: Array<{ itemId: EntityId; quantity: number }>;
  /**
   * 可编程完成条件（由 AI 在协商时设定，引擎自动判定）：
   * reach=到达地点 / talk=与角色交谈 / kill=击杀角色 / collect=持有物品达数量。
   * 满足后引擎自动发 PROMISE_FULFILLED 并发放报酬——玩家不能「点一下领取」。
   */
  trigger?: {
    kind: "reach" | "talk" | "kill" | "collect";
    targetId?: EntityId;
    required?: number;
  };
}
