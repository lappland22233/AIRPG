/**
 * 回合数推导（**唯一实现**，P2-3）。
 *
 * 历史问题：`turn-pipeline` 与 `timeline-manager` 各有一套推导，且后者只排除
 * SPAWN / COMBAT，导致回档 / 分支 / 导入后 AI 提议批次被当成玩家回合，
 * 回合数被放大（进而让 25 回合周期快照错位、任务超时提前触发）。
 *
 * 规则：按来源行动去重计数，剔除系统伪行动——
 * - `ai-prop-*`（AI 提议落地批）/ `ai-confirm-*`（玩家确认单条）/ `npc-agency-*`（NPC 自主行动批）；
 * - `spawn_character` / `start_combat`（actionId 为随机 uuid，按整批事件类型识别）。
 *
 * 新事件显式记录行动是否计入探索回合；旧事件按来源与类型兼容推导。
 */

import type { GameEvent } from "@/types";

/** 系统伪行动前缀：AI 提议、玩家确认、NPC 自主行动批与战斗行动 */
const PSEUDO_ACTION_PREFIX_RE = /^(ai-prop|ai-confirm|npc-agency|combat|loot|quest-deadline|skill-learn)-/;

/** 系统伪行动产生的事件类型（spawn_character / start_combat） */
const PSEUDO_ACTION_EVENT_TYPES = new Set(["CHARACTER_SPAWNED", "COMBAT_STARTED", "SKILL_LEARNED"]);
const INTERNAL_BATCH_EVENTS = new Set(["LOOT_DROPPED", "LOOT_CLAIMED", "LOOT_DISCARDED", "SKILL_LEARNED", "COMBAT_ACTION_TAKEN"]);

/** 由事件日志推导玩家回合数（剔除系统伪行动） */
export function countPlayerTurns(events: GameEvent[]): number {
  const byAction = new Map<string, GameEvent[]>();
  for (const event of events) {
    const list = byAction.get(event.sourceActionId);
    if (list) list.push(event);
    else byAction.set(event.sourceActionId, [event]);
  }
  let turns = 0;
  for (const [actionId, list] of byAction) {
    const marked = list.find((event) => typeof event.countsAsPlayerTurn === "boolean");
    if (marked) {
      if (marked.countsAsPlayerTurn) turns += 1;
      continue;
    }
    if (actionId === "world-roster-companions") continue;
    if (PSEUDO_ACTION_PREFIX_RE.test(actionId)) continue;
    if (list.some((event) => INTERNAL_BATCH_EVENTS.has(event.type))) continue;
    if (list.every((e) => PSEUDO_ACTION_EVENT_TYPES.has(e.type))) continue;
    turns += 1;
  }
  return turns;
}
