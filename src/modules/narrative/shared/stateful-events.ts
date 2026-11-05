/**
 * 状态变化事件集合（单一来源）。
 * repetition-detector 与 stagnation-detector 共同引用，消除重复定义与不一致。
 */

/** 产生实质状态变化的事件类型（用于停滞检测与剧情重复判定） */
export const STATEFUL_EVENT_TYPES = new Set([
  "PLAYER_MOVED",
  "ITEM_ACQUIRED",
  "ITEM_REMOVED",
  "ITEM_CONSUMED",
  "GOLD_CHANGED",
  "DAMAGE_APPLIED",
  "CHARACTER_DIED",
  "CHARACTER_INCAPACITATED",
  "CHARACTER_RECOVERED",
  "CHARACTER_HEALED",
  "QUEST_ACCEPTED",
  "QUEST_STAGE_CHANGED",
  "QUEST_COMPLETED",
  "QUEST_FAILED",
  "QUEST_ABANDONED",
  "RELATION_CHANGED",
  "FAVORABILITY_CHANGED",
  "FACTION_REPUTATION_CHANGED",
  "NPC_LEARNED_FACT",
  "PROMISE_MADE",
  "PROMISE_FULFILLED",
  "PROMISE_BROKEN",
  "LEVEL_UP",
  "EXPERIENCE_GAINED",
  "NPC_MOVED",
  "COMPANION_RECRUITED",
  "COMPANION_DISMISSED",
  "CHARACTER_REVIVED",
  "LOOT_DROPPED",
]);

/** 判断事件类型集合中是否包含状态变化事件 */
export function hasStatefulEvent(eventTypes: string[]): boolean {
  return eventTypes.some((t) => STATEFUL_EVENT_TYPES.has(t));
}
