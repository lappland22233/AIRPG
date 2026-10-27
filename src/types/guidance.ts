/**
 * 目标指示与推荐行动的派生类型。
 *
 * 注意：这些是 **UI 派生类型**，由 modules/guidance 的纯函数从权威状态推导得出，
 * 不入存档、不进 GameState、不参与事件溯源。
 */

import type { EntityId } from "./common";
import type { ObjectiveProgress, QuestType } from "./quests";

/** 目标种类：具体目标 / 任务收尾 / 自由探索 / 结局终态 */
export type GoalKind = "objective" | "wrap_up" | "explore" | "ending";

/** 「当前目标」——纯函数推导，UI 只读渲染 */
export interface GuidanceGoal {
  kind: GoalKind;
  /** 来源任务（explore / ending 时为 null） */
  questId: EntityId | null;
  questTitle: string;
  /** 任务类型（chip 配色：main→chip-accent，weekly→chip-info，side→chip） */
  questType: QuestType | null;
  /** 当前阶段序号（QuestState.stage） */
  stageIndex: number;
  /** 当前阶段标题（QuestDefinition.stages[stage].title，缺失为空串） */
  stageTitle: string;
  /** 焦点目标（kind=objective 时非空）：当前阶段第一个未完成 objective */
  objective: ObjectiveProgress | null;
  /** 顶栏 chip 用短摘要，建议 ≤ 20 字 */
  summary: string;
  /** 目标卡正文说明 */
  detail: string;
  /** 焦点目标关联地点（objective.targetId 解析为地点时） */
  targetLocationId: EntityId | null;
  /** 焦点目标关联角色（objective.targetId 解析为角色时） */
  targetCharacterId: EntityId | null;
  /** 当前阶段进度 0..1（阶段内 objectives 完成数 / 总数） */
  progress: number;
  /** 目标对象是否就在当前地点或相邻地点（决定是否「立即可做」） */
  actionableHere: boolean;
  /** 当前普通任务的剩余探索行动或旧档计时提示。 */
  deadlineLabel?: string;
}

/** 两段式引导的单个前置步骤 */
export interface RecommendedStep {
  label: string;
  actionType: string;
  parameters: Record<string, unknown>;
  targetIds: EntityId[];
  /** 玩家已走过的步骤（UI 划掉） */
  done: boolean;
}

/** 一条推荐行动：可直接点按执行的 (actionType, parameters, targetIds) 三元组 */
export interface RecommendedAction {
  /** 稳定 key：`${actionType}:${targetIds.join(",")}:${JSON.stringify(parameters)}:${source}`（含参数以避免撞 key） */
  id: string;
  /** 按钮文案，如「前往旧灯塔」「与雾祷者·伊兰交谈」 */
  label: string;
  /** 核心行动类型：move / talk / attack / investigate / accept_quest / rest 等 */
  actionType: string;
  parameters: Record<string, unknown>;
  targetIds: EntityId[];
  /** 优先级：1 最高（AI 建议占 0），数值小排前面 */
  priority: number;
  /** 理由文案（按钮旁小字），如「主线目标：进入旧灯塔」 */
  reason: string;
  /** 两段式引导：目标不在当前地点时的前置步骤链，每步均可点，按序执行 */
  steps: RecommendedStep[];
  source: "goal" | "quest_available" | "context" | "ai";
}
