/**
 * 行动与事件模型：回合管道的输入（GameAction）与产出（GameEvent / ProposedEvent）。
 */

import type { ActionId, EntityId, EventId, Importance, TurnId, TimelineId } from "./common";

export type ActionSource = "player" | "npc" | "ai_proposal" | "system";

/** 一次玩家/AI/系统行动（幂等键 = id） */
export interface GameAction {
  id: ActionId;
  turnId: TurnId;
  /** 行动类型，须在 ActionTypeRegistry 注册（核心或插件） */
  type: string;
  actorId: EntityId;
  targetIds: EntityId[];
  /** 受行动类型 parameterSchema 约束 */
  parameters: Record<string, unknown>;
  source: ActionSource;
  /** wall-clock，仅诊断用，不得进入稳定 Prompt 前缀 */
  createdAt: number;
  /** 结算所依据的规则版本 */
  rulesetVersion: number;
}

/** 已提交事件（不可变） */
export interface GameEvent {
  id: EventId;
  timelineId: TimelineId;
  turnId: TurnId;
  /** 时间线内单调递增 */
  seq: number;
  /** 事件类型，须在 EventTypeRegistry 注册 */
  type: string;
  actorId?: EntityId;
  targetIds: EntityId[];
  /** 受事件类型 payloadSchema 约束 */
  payload: Record<string, unknown>;
  /** 世界内时间戳（time-engine 世界时钟） */
  occurredAt: number;
  sourceActionId: ActionId;
  /** 新事件明确标记是否属于计时探索行动，旧事件按来源行动兼容推导。 */
  countsAsPlayerTurn?: boolean;
  rulesetVersion: number;
  /** 因果关联 */
  causationIds?: EventId[];
  importance: Importance;
}

/** 待提交事件（结算产物，尚未成为事实） */
export interface ProposedEvent {
  type: string;
  actorId?: EntityId;
  targetIds?: EntityId[];
  payload: Record<string, unknown>;
  /** 结算/提议理由（调试可见） */
  reason: string;
  importance: Importance;
}

/** 行动校验失败原因 */
export type ActionRejectionReason =
  | "unknown_action_type"
  | "invalid_parameters"
  | "actor_not_found"
  | "actor_dead"
  | "actor_unavailable"
  | "target_not_found"
  | "target_unreachable"
  | "location_forbidden"
  | "missing_item"
  | "insufficient_resource"
  | "cooldown"
  | "precondition_failed"
  | "permission_denied"
  | "ruleset_conflict";

export interface ActionRejection {
  ok: false;
  reason: ActionRejectionReason;
  detail: string;
}

export interface ActionAccepted {
  ok: true;
  events: ProposedEvent[];
}

export type ActionResolution = ActionAccepted | ActionRejection;

/** 事务提交结果（幂等：重复 actionId 返回既有结果） */
export interface CommitResult {
  actionId: ActionId;
  committed: boolean;
  /** true 表示该 actionId 此前已提交，本次为幂等返回 */
  duplicate: boolean;
  events: GameEvent[];
  /** 权威状态变更摘要（调试面板"状态差异"用） */
  stateDiff: Record<string, unknown>;
}
