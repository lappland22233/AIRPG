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
 * 只在状态头缺失（或导入/回档重建）时使用；正常路径以状态头为准。
 */

import type { GameEvent } from "@/types";

/** 系统伪行动前缀：AI 提议、玩家确认、NPC 自主行动批与战斗行动 */
const PSEUDO_ACTION_PREFIX_RE = /^(ai-prop|ai-confirm|npc-agency|combat)-/;

/** 系统伪行动产生的事件类型（spawn_character / start_combat） */
const PSEUDO_ACTION_EVENT_TYPES = new Set(["CHARACTER_SPAWNED", "COMBAT_STARTED"]);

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
    if (PSEUDO_ACTION_PREFIX_RE.test(actionId)) continue;
    if (list.every((e) => PSEUDO_ACTION_EVENT_TYPES.has(e.type))) continue;
    turns += 1;
  }
  return turns;
}
