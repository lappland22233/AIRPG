/**
 * 通用基础类型：标识、重要性分级、可释放对象、受限 JSON Schema、
 * 规则条件/效果、随机源、质量评分。
 */

export type EntityId = string;
export type WorldId = EntityId;
export type TimelineId = string; // "main" | uuid
export type TurnId = string;
export type ActionId = string;
export type EventId = string;

/** 事件与记忆的重要性分级 */
export type Importance = "S" | "A" | "B" | "C";

export interface Disposable {
  dispose(): void;
}

/** 自研最小 JSON Schema 子集（不引入 ajv） */
export interface JsonSchema {
  type: "object" | "array" | "string" | "number" | "integer" | "boolean";
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: Array<string | number | boolean>;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  additionalProperties?: boolean;
  description?: string;
}

/** 结构化规则条件（数据驱动，非任意代码） */
export type RuleCondition =
  | { kind: "attribute"; entityId: EntityId; attribute: string; op: ">=" | "<=" | ">" | "<" | "=="; value: number }
  | { kind: "hasItem"; entityId: EntityId; itemId: EntityId; quantity?: number }
  | { kind: "questStatus"; questId: EntityId; status: string }
  | { kind: "questStage"; questId: EntityId; stage: number }
  | { kind: "atLocation"; entityId: EntityId; locationId: EntityId }
  | { kind: "alive"; entityId: EntityId }
  | { kind: "relation"; subjectId: EntityId; targetId: EntityId; dimension: string; op: ">=" | "<="; value: number }
  | { kind: "factionReputation"; entityId: EntityId; factionId: EntityId; op: ">=" | "<="; value: number }
  /** 任务目标全部完成（周任务默认成功条件；空目标恒为未完成，防「生成即完成」） */
  | { kind: "questObjectivesCompleted"; questId: EntityId }
  /** 统计满足类型/状态的任务数量（周任务完成度由此进入结局条件）。
   *  字面量联合内联于此，避免 common ↔ quests 类型环 */
  | {
      kind: "questCount";
      questType?: "main" | "side" | "hidden" | "weekly" | "any";
      status?: "locked" | "available" | "active" | "completed" | "failed" | "abandoned" | "any";
      op: ">=" | "<=" | ">" | "<" | "==";
      value: number;
    }
  /** 连续「有完成周任务」的周数（自当前周向前计） */
  | { kind: "weeklyStreak"; op: ">=" | "<=" | ">" | "<" | "=="; value: number }
  | { kind: "custom"; conditionId: string; params?: Record<string, unknown> };

/** 结构化规则效果 */
export type RuleEffect =
  | { kind: "heal"; amount: number | string }
  | { kind: "damage"; amount: number | string; damageType?: string }
  | { kind: "restoreMp"; amount: number | string }
  | { kind: "restoreStamina"; amount: number | string }
  | { kind: "addStatus"; effectId: string; durationTurns?: number }
  | { kind: "removeStatus"; effectId: string }
  | { kind: "attributeBonus"; attribute: string; amount: number; temporary: boolean; durationTurns?: number }
  | { kind: "custom"; effectId: string; params?: Record<string, unknown> };

/** 可测试随机源：实现方可注入种子，保证可复现 */
export interface RandomSource {
  /** [0,1) 均匀分布 */
  next(): number;
  /** [min,max] 闭区间整数 */
  int(min: number, max: number): number;
  /** 概率 p 是否命中 */
  chance(p: number): boolean;
  /** 当前内部状态快照（用于记录/复现） */
  snapshot(): number;
}

/** 叙事质量评分（启发式，分项可配置权重） */
export interface QualityScore {
  overall: number; // 0-1
  relevance: number; // 与当前行动相关性
  consistency: number; // 世界事实一致性
  novelty: number; // 与近期叙事差异性
  newInfo: number; // 是否产生新信息
  progression: number; // 是否推动目标/冲突
  characterVoice: number; // 人物独特性
  repetitionPenalty: number; // 无意义重复扣分
  styleMatch: number; // 文风遵循
}

/** 世界模板（世界创建器模板入口） */
export interface WorldTemplate {
  id: string;
  name: string;
  style: string;
  summary: string;
  build(): import("./world").WorldDefinition;
}
