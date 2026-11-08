/**
 * 任务状态机。
 */

import type { EntityId, EventId, TimelineId, WorldId } from "./common";
import type { RuleCondition } from "./common";
import type { QuestDefinition } from "./world";

export type QuestStatus = "locked" | "available" | "active" | "completed" | "failed" | "abandoned";
export type QuestType = "main" | "side" | "hidden" | "weekly";
export type ObjectiveType = "kill" | "collect" | "talk" | "reach" | "custom";

export interface ObjectiveProgress {
  objectiveId: string;
  description: string;
  type: ObjectiveType;
  targetId?: EntityId;
  required: number;
  current: number;
  completed: boolean;
  dynamicRule?: RuleCondition;
}

export interface QuestHistoryEntry {
  from: QuestStatus | null;
  to: QuestStatus;
  at: number;
  eventId: EventId;
  note?: string;
  /** 阶段推进的起点（仅 QUEST_STAGE_CHANGED 记录，P2-2：不再用固定 from/to 伪装状态变迁） */
  fromStage?: number;
  /** 阶段推进的终点 */
  toStage?: number;
}

export interface QuestState {
  id: EntityId;
  definitionId: EntityId;
  worldId: WorldId;
  timelineId: TimelineId;
  title: string;
  type: QuestType;
  status: QuestStatus;
  stage: number;
  objectives: ObjectiveProgress[];
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  history: QuestHistoryEntry[];
  relatedCharacters: EntityId[];
  relatedLocations: EntityId[];
  repeatCount: number;
  rewardsClaimed: boolean;
  /** 最近一次接受后的探索行动计数；接受行动本身不占后续额度。旧存档可由事件回补。 */
  acceptedAtTurn?: number;
  /** 用满额度后的计数；下一次探索行动前失败，当前行动的后续结果仍可完成任务。 */
  expiresAtTurn?: number;
  /** 周任务：所属周序号（0 起）；非周任务无此字段 */
  weekIndex?: number;
  /** 周任务：到期世界时间（分钟）；到点即作废（不惩罚） */
  expiresAtWorldTime?: number;
  /** 周任务：动态生成的定义快照。周任务不在 world.quests 中，快照恢复后须靠它查定义 */
  weeklyDefinition?: QuestDefinition;
}

/** 状态机合法迁移表 */
export const QUEST_TRANSITIONS: Record<QuestStatus, QuestStatus[]> = {
  locked: ["available"],
  available: ["active", "locked", "failed"],
  active: ["completed", "failed", "abandoned"],
  completed: ["active"], // 仅可重复任务重新激活
  failed: [],
  abandoned: [],
};

export function canTransition(from: QuestStatus, to: QuestStatus): boolean {
  return QUEST_TRANSITIONS[from].includes(to);
}
