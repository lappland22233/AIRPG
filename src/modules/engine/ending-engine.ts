/**
 * 结局引擎：按世界规则集的 endingConditions 判定是否抵达结局。
 * 结局由权威状态推导（不是玩家行动的直接产物），一经触发不再重复；
 * 触发事实以 ENDING_TRIGGERED 事件记录，可被事件溯源完整重建。
 *
 * 候选（条件非空 && 全部满足 && ending 存在）多于一个时按 ruleset.endingSelection 选择：
 * - "first_match"：声明顺序最早者（旧「取第一条满足」行为）
 * - "influence_weighted"（缺省）：endingInfluenceScore 最大者，同分取声明顺序最早者
 * 向后兼容不变量：无任何 endingInfluences 命中时所有 score = 0，
 * tie-break = 声明顺序，与旧「取第一条满足」逐位一致。
 */

import type { EntityId, ProposedEvent, QuestType } from "@/types";
import type { GameState } from "./game-state";
import { evaluateCondition, questDefinitionOf } from "./quest-engine";

/** 各类任务的结局影响权重（已完成任务的 endingInfluences 命中时累加） */
export const ENDING_INFLUENCE_WEIGHTS: Record<QuestType, number> = { main: 3, side: 2, hidden: 2, weekly: 1 };

/**
 * 某结局的影响分：已完成任务（status === "completed"）且其定义的
 * endingInfluences 包含该结局时，按任务类型权重累加。
 * 周任务定义查内联快照（weeklyDefinition），不依赖 world.quests。
 */
export function endingInfluenceScore(state: GameState, endingId: EntityId): number {
  let score = 0;
  for (const quest of state.quests.values()) {
    if (quest.status !== "completed") continue;
    const def = questDefinitionOf(state, quest);
    if (def?.endingInfluences?.includes(endingId)) {
      score += ENDING_INFLUENCE_WEIGHTS[quest.type] ?? 0;
    }
  }
  return score;
}

/**
 * 结局判定：收集全部候选，再按 ruleset.endingSelection 选出唯一触发的结局。
 * 条件为空的规则不视为满足（避免结局在开局瞬间自动触发）。
 */
export function deriveEndingEvents(state: GameState): ProposedEvent[] {
  if (state.currentEndingId) return [];
  const player = [...state.characters.values()].find((c) => c.kind === "player");

  // 收集全部候选（保持声明顺序，供 tie-break 使用）
  const candidates: Array<{ endingId: EntityId; name: string }> = [];
  for (const rule of state.world.ruleset.endingConditions) {
    if (rule.conditions.length === 0) continue;
    if (!rule.conditions.every((cond) => evaluateCondition(cond, state, player?.id))) continue;
    const ending = state.world.endings.find((e) => e.id === rule.endingId);
    if (!ending) continue;
    candidates.push({ endingId: ending.id, name: ending.name });
  }
  if (candidates.length === 0) return [];

  // 选择：first_match 取声明顺序最早；influence_weighted 取分最高（同分取声明顺序最早）
  let chosen = candidates[0];
  if ((state.world.ruleset.endingSelection ?? "influence_weighted") === "influence_weighted") {
    let best = -1;
    for (const candidate of candidates) {
      const score = endingInfluenceScore(state, candidate.endingId);
      if (score > best) {
        best = score;
        chosen = candidate;
      }
    }
  }

  return [
    {
      type: "ENDING_TRIGGERED",
      payload: { endingId: chosen.endingId },
      reason: `结局：${chosen.name}`,
      importance: "S",
    },
  ];
}
