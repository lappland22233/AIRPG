/**
 * 剧情停滞检测：连续多轮无状态变化时识别并给出建议。
 * 不强制每轮出现新事件——只提示，由叙事导演决定如何破局。
 */

import type { NarrativeSample } from "./repetition-detector";

export interface StagnationReport {
  stagnantTurns: number;
  isStagnant: boolean;
  /** 建议的破局方向（来自未解决问题/目标/资源限制） */
  suggestions: string[];
}

const STATEFUL_EVENTS = new Set([
  "PLAYER_MOVED", "ITEM_ACQUIRED", "ITEM_REMOVED", "ITEM_CONSUMED", "GOLD_CHANGED",
  "DAMAGE_APPLIED", "CHARACTER_DIED", "QUEST_ACCEPTED", "QUEST_STAGE_CHANGED",
  "QUEST_COMPLETED", "QUEST_FAILED", "QUEST_ABANDONED", "RELATION_CHANGED",
  "FACTION_REPUTATION_CHANGED", "NPC_LEARNED_FACT", "PROMISE_MADE", "LEVEL_UP",
]);

export function detectStagnation(
  history: NarrativeSample[],
  threshold = 4,
  unresolvedQuestions: string[] = [],
): StagnationReport {
  let stagnantTurns = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const hasStateChange = history[i].eventTypes.some((t) => STATEFUL_EVENTS.has(t));
    if (hasStateChange) break;
    stagnantTurns += 1;
  }
  const suggestions: string[] = [];
  if (stagnantTurns >= threshold) {
    suggestions.push("剧情已停滞，建议从未解决问题推进：");
    for (const question of unresolvedQuestions.slice(0, 3)) {
      suggestions.push(`- ${question}`);
    }
    suggestions.push("或从角色目标变化、资源限制、时间压力、环境变化中选取自然切入点。");
    suggestions.push("注意：不得为降低重复率而创造无关新事件。");
  }
  return { stagnantTurns, isStagnant: stagnantTurns >= threshold, suggestions };
}

export { STATEFUL_EVENTS };
