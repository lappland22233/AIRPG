/**
 * 承诺触发器（可编程任务条件）的自动判定。
 *
 * 设计原则：**完成条件必须可被引擎判定**，不给「点一下领取」留口子。
 * AI 在协商交易时设定 trigger（reach/talk/kill/collect），引擎在每次提交的派生阶段检查：
 * 满足即派生 PROMISE_FULFILLED + 报酬事件（同一事务落地）；未满足则什么都不做。
 *
 * 只读状态并产生待提交的事件；奖励实例 ID 随事件持久化，重放时不会重新生成。
 */

import type { GameEvent, ProposedEvent } from "@/types";
import type { GameState } from "./game-state";
import { uuid } from "@/utils/uuid";

/** 背包里某物品的总数 */
function countItem(state: GameState, characterId: string, itemId: string): number {
  const character = state.characters.get(characterId);
  if (!character) return 0;
  return character.inventory.filter((slot) => slot.itemId === itemId).reduce((sum, slot) => sum + slot.quantity, 0);
}

/**
 * 检查所有 pending 承诺：本轮事件或当前状态是否已满足触发条件。
 * 满足时产出 PROMISE_FULFILLED + 报酬（金币/物品），并带上 `rewardGranted: true` 供归约与叙事区分。
 */
export function derivePromiseEvents(state: GameState, triggerEvents: GameEvent[]): ProposedEvent[] {
  const derived: ProposedEvent[] = [];
  const player = [...state.characters.values()].find((c) => c.kind === "player");
  if (!player) return derived;

  const reservedItems = new Map<string, number>();
  for (const promise of state.promises) {
    if (promise.status !== "pending" || !promise.trigger) continue;
    const trigger = promise.trigger;
    const events: GameEvent[] = triggerEvents;
    let satisfied = false;

    switch (trigger.kind) {
      case "reach":
        satisfied = events.some(
          (event) =>
            event.type === "PLAYER_MOVED" &&
            event.actorId === player.id &&
            (!trigger.targetId || String(event.payload.toLocationId) === trigger.targetId),
        );
        break;
      case "talk":
        satisfied = events.some(
          (event) => event.type === "CHARACTER_TALKED" && event.actorId === player.id && String(event.payload.characterId) === trigger.targetId,
        );
        break;
      case "kill":
        satisfied = events.some(
          (event) => event.type === "CHARACTER_DIED" && String(event.payload.characterId) === trigger.targetId,
        );
        break;
      case "collect":
        satisfied = !!trigger.targetId && countItem(state, player.id, trigger.targetId) - (reservedItems.get(trigger.targetId) ?? 0) >= (trigger.required ?? 1);
        break;
      default:
        break;
    }
    if (!satisfied) continue;

    derived.push({
      type: "PROMISE_FULFILLED",
      actorId: player.id,
      targetIds: promise.npcId ? [promise.npcId] : [],
      payload: { promiseId: promise.id, npcId: promise.npcId, rewardGranted: true },
      reason: "约定的条件已达成",
      importance: "B",
    });
    // 若条件是收集类任务，达成时必须将对应数量的物品从玩家背包扣除交付
    if (trigger.kind === "collect" && trigger.targetId) {
      reservedItems.set(trigger.targetId, (reservedItems.get(trigger.targetId) ?? 0) + (trigger.required ?? 1));
      derived.push({
        type: "ITEM_REMOVED",
        actorId: player.id,
        targetIds: promise.npcId ? [promise.npcId] : [],
        payload: {
          itemId: trigger.targetId,
          quantity: trigger.required ?? 1,
          reason: "履行承诺交付物品",
        },
        reason: "交付约定的任务物品",
        importance: "A",
      });
    }
    for (const reward of promise.rewardItems ?? []) {
      derived.push({
        type: "ITEM_ACQUIRED",
        actorId: player.id,
        targetIds: [],
        payload: { itemId: reward.itemId, quantity: reward.quantity, instanceId: uuid() },
        reason: "履行约定的报酬",
        importance: "B",
      });
    }
    if (promise.rewardGold && promise.rewardGold > 0) {
      derived.push({
        type: "GOLD_CHANGED",
        actorId: player.id,
        targetIds: [],
        payload: { currencyId: state.world.currencies[0]?.id ?? "gold", delta: promise.rewardGold, reason: "履行约定的报酬" },
        reason: "报酬",
        importance: "B",
      });
    }
  }
  return derived;
}

/** 条件的人类可读描述（任务页展示用） */
export function describePromiseTrigger(trigger: { kind: string; targetId?: string; required?: number }): string {
  switch (trigger.kind) {
    case "reach":
      return "前往指定地点";
    case "talk":
      return "与指定角色交谈";
    case "kill":
      return "击杀指定目标";
    case "collect":
      return `持有指定物品 ×${trigger.required ?? 1}`;
    default:
      return "未知条件";
  }
}
