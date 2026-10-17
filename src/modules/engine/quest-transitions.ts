/**
 * 任务状态机（从 types/quests 再导出，避免引擎模块直接依赖 types  barrel 的循环风险）。
 */

export { QUEST_TRANSITIONS, canTransition } from "@/types/quests";
export type { QuestStatus } from "@/types/quests";
