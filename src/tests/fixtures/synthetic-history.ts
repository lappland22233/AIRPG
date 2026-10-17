/**
 * 合成历史夹具：生成 N 回合的事件历史（记忆/性能测试用）。
 * 覆盖：重要人物死亡、唯一物品丢失、多阶段任务、互斥分支、
 * NPC 得知/不知道秘密、承诺及兑现、阵营变化、规则修改。
 */

import type { GameEvent, Importance, TimelineId, WorldId } from "@/types";

export interface SyntheticHistoryOptions {
  worldId: WorldId;
  timelineId?: TimelineId;
  turns: number;
  /** 关键实体 ID（用于检索断言） */
  keyCharacterId?: string;
  keyItemId?: string;
  keyQuestId?: string;
}

export interface SyntheticHistory {
  events: GameEvent[];
  /** 注入的关键事实（检索断言用） */
  keyFacts: {
    deathEventId: string;
    uniqueItemLostEventId: string;
    promiseEventId: string;
    secretLearnedEventId: string;
  };
}

export function generateSyntheticHistory(options: SyntheticHistoryOptions): SyntheticHistory {
  const timelineId = options.timelineId ?? "main";
  const events: GameEvent[] = [];
  const keyCharacterId = options.keyCharacterId ?? "npc-key-1";
  const keyItemId = options.keyItemId ?? "item-unique-1";
  const keyQuestId = options.keyQuestId ?? "quest-main";

  let seq = 0;
  const push = (type: string, payload: Record<string, unknown>, importance: Importance, actorId?: string): GameEvent => {
    seq += 1;
    const event: GameEvent = {
      id: `syn-${seq}`,
      timelineId,
      turnId: `turn-${seq}`,
      seq,
      type,
      actorId,
      targetIds: [],
      payload,
      occurredAt: seq * 30,
      sourceActionId: `act-${seq}`,
      rulesetVersion: 1,
      importance,
    };
    events.push(event);
    return event;
  };

  // 早期：关键承诺（S 级）
  const promiseEvent = push("PROMISE_MADE", { promiseId: "p-1", npcId: keyCharacterId, description: "护送商队穿越雾霭森林" }, "S", keyCharacterId);

  // 中段：唯一物品丢失（S 级）
  const uniqueItemLost = push(
    "ITEM_REMOVED",
    { itemId: keyItemId, quantity: 1, reason: "战斗中遗落" },
    "S",
    "player-1",
  );

  // 中段：NPC 得知秘密
  const secretLearned = push(
    "NPC_LEARNED_FACT",
    { npcId: keyCharacterId, factId: "secret-lighthouse", sourceEventId: "src-1", knowledgeKind: "certain" },
    "A",
    keyCharacterId,
  );

  // 后段：关键人物死亡（S 级）
  const deathEvent = push(
    "CHARACTER_DIED",
    { characterId: keyCharacterId, cause: "灯塔坍塌", locationId: "loc-lighthouse" },
    "S",
    keyCharacterId,
  );

  // 填充大量普通事件（B/C 级：移动、对话、时间推进）
  for (let turn = 1; turn <= options.turns; turn++) {
    if (turn % 7 === 0) {
      push("PLAYER_MOVED", { fromLocationId: "loc-a", toLocationId: `loc-${turn % 5}`, travelMinutes: 10 }, "B", "player-1");
    } else if (turn % 11 === 0) {
      push("CHARACTER_TALKED", { characterId: `npc-${turn % 4}`, topic: "日常寒暄" }, "C", "player-1");
    } else if (turn % 13 === 0) {
      push("WORLD_TIME_ADVANCED", { from: (turn - 1) * 30, to: turn * 30, minutes: 30, reason: "行动" }, "B", "player-1");
    } else if (turn % 17 === 0) {
      push("GOLD_CHANGED", { currencyId: "gold", delta: -5, reason: "购物", balanceAfter: 100 - turn }, "B", "player-1");
    } else if (turn % 23 === 0) {
      push("RELATION_CHANGED", { subjectId: "player-1", targetId: `npc-${turn % 4}`, dimension: "trust", delta: 2, valueAfter: turn % 50 }, "A", "player-1");
    } else if (turn % 29 === 0) {
      push("QUEST_OBJECTIVE_PROGRESS", { questId: keyQuestId, objectiveId: "obj-1", current: turn, required: 100 }, "B", "player-1");
    } else {
      push("CHARACTER_TALKED", { characterId: `npc-${turn % 4}`, topic: "闲聊" }, "C", "player-1");
    }
  }

  // 任务完成（S 级）与规则修改（S 级）
  push("QUEST_COMPLETED", { questId: keyQuestId }, "S", "player-1");
  push("RULESET_CHANGED", { fromVersion: 1, toVersion: 2, changedBy: "world_creator", diffSummary: "调整经验曲线" }, "S", "system");

  return {
    events,
    keyFacts: {
      deathEventId: deathEvent.id,
      uniqueItemLostEventId: uniqueItemLost.id,
      promiseEventId: promiseEvent.id,
      secretLearnedEventId: secretLearned.id,
    },
  };
}
