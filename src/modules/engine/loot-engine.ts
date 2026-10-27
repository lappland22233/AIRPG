/**
 * 战斗战利品：击败 NPC 后的掉落结算。
 * 事件溯源约束：本模块只产出 ProposedEvent（不直接改状态），由回合管道归约落地。
 *
 * 掉落公式（mult = rewardMultiplierOf(favorabilityOf(state, defeatedNpcId, victorId))，
 * 即「战败 NPC → 胜者」的好感倍率，>1 表示玩家得利）：
 * - 货币：Math.round(持有货币 × mult) 给胜者，源 NPC 对应货币清零（delta = -持有）；
 *   金额为 0 则不产事件。
 * - 物品：每件 Math.max(1, Math.round(持有数量 × mult)) 给胜者（max(1,…) 保证不吞物品），
 *   同时从源 NPC 清掉（ITEM_REMOVED 数量 = 其持有数量）。
 * - reason 注明「战利品（好感加成 ×1.35）」类文案（mult !== 1 时）。
 *
 * auto 立即入包；prompt/manual 先移出战败者库存、冻结为地点上的待领取包。
 */

import { uuid } from "@/db/uuid";
import type { ProposedEvent } from "@/types";
import type { LootDrop, ResolveLootInput } from "@/types/loot";
import type { GameState } from "./game-state";
import { buildAcquireEvents, EngineRuleError } from "./inventory-engine";
import { favorabilityOf, rewardMultiplierOf } from "@/modules/relations/favorability";
import { checkedLootSelection } from "./loot-events";

/**
 * 击败 NPC 后的掉落：掉其持有的物品与货币，按 NPC 对玩家的好感度加成。
 * 空背包且零货币的 NPC 返回空数组（不产生任何事件）。
 */
export function buildLootEvents(state: GameState, defeatedNpcId: string, victorId: string, combatId?: string): ProposedEvent[] {
  const defeated = state.characters.get(defeatedNpcId);
  if (!defeated) throw new EngineRuleError(`角色不存在：${defeatedNpcId}`);
  const victor = state.characters.get(victorId);
  if (!victor) throw new EngineRuleError(`角色不存在：${victorId}`);

  const mult = rewardMultiplierOf(favorabilityOf(state, defeatedNpcId, victorId));
  const lootRules = state.world.ruleset.combat.lootRules;
  const bonusText = mult !== 1 ? `（好感加成 ×${mult}）` : "";
  const reason = `战利品${bonusText}`;
  const encounterId = combatId ?? `encounter-${defeatedNpcId}-${state.lastEventSeq}`;
  const dropId = `loot-${encounterId}-${defeatedNpcId}`;
  const drop: LootDrop = {
    id: dropId, combatId: encounterId, sourceNpcId: defeatedNpcId, recipientId: victorId,
    locationId: defeated.locationId, mode: lootRules === "prompt" ? "prompt" : "manual",
    createdAtWorldTime: state.worldTime, currencies: {}, items: [],
  };

  const events: ProposedEvent[] = [];

  // ---- 货币：round(持有 × mult) 给胜者，源 NPC 清零；金额为 0 不产事件 ----
  for (const [currencyId, balance] of Object.entries(defeated.currencies)) {
    if (!(balance > 0)) continue;
    const delta = Math.round(balance * mult);
    if (delta <= 0) continue;
    if (lootRules === "auto") {
      events.push({
        type: "GOLD_CHANGED", actorId: victorId, targetIds: [defeatedNpcId],
        payload: { currencyId, delta, reason, balanceAfter: (victor.currencies[currencyId] ?? 0) + delta },
        reason, importance: "B",
      });
    } else drop.currencies[currencyId] = delta;
    events.push({
      type: "GOLD_CHANGED",
      actorId: defeatedNpcId,
      targetIds: [victorId],
      payload: { currencyId, delta: -balance, reason, balanceAfter: 0 },
      reason,
      importance: "B",
    });
  }

  // ---- 物品：max(1, round(数量 × mult)) 给胜者，源 NPC 清掉（按 itemId 聚合，避免多槽位重复） ----
  const heldItems = new Map<string, number>();
  for (const slot of defeated.inventory) {
    if (slot.quantity > 0) heldItems.set(slot.itemId, (heldItems.get(slot.itemId) ?? 0) + slot.quantity);
  }
  for (const [itemId, held] of heldItems) {
    const amount = Math.max(1, Math.round(held * mult));
    if (lootRules === "auto") {
      events.push({
        type: "ITEM_ACQUIRED", actorId: victorId, targetIds: [defeatedNpcId],
        payload: { itemId, quantity: amount, instanceId: uuid(), source: reason },
        reason, importance: "A",
      });
    } else drop.items.push({ id: `${dropId}:item:${drop.items.length}`, itemId, quantity: amount });
    events.push({
      type: "ITEM_REMOVED",
      actorId: defeatedNpcId,
      targetIds: [victorId],
      payload: { itemId, quantity: held, reason },
      reason,
      importance: "A",
    });
  }
  if (lootRules !== "auto" && (drop.items.length > 0 || Object.keys(drop.currencies).length > 0)) {
    events.push({
      type: "LOOT_DROPPED", actorId: victorId, targetIds: [defeatedNpcId],
      payload: { drop }, reason: `${reason}，留在原地点等待领取`, importance: "A",
    });
  }
  return events;
}

/**
 * 整理奖励的纯规划器。运行时以无计时的专门事务提交，不能交给 AI 提议路径逐条容错。
 * 先校验全部选择，再产出财产变更与清单更新；任何错误都不留下半领取状态。
 */
export function buildResolveLootEvents(
  state: GameState,
  actorId: string,
  input: ResolveLootInput,
  inCombat = false,
): ProposedEvent[] {
  const actor = state.characters.get(actorId);
  if (!actor || actor.kind !== "player" || !actor.alive || actor.hp <= 0 || actor.actionState === "incapacitated") {
    throw new EngineRuleError("只有可行动的玩家能处理战利品");
  }
  if (inCombat || actor.actionState === "in_combat") throw new EngineRuleError("战斗中不能领取或放弃战利品");
  const drop = state.pendingLoot.get(input.dropId);
  if (!drop) throw new EngineRuleError("战利品已领取、放弃或不存在");
  if (drop.recipientId !== actorId) throw new EngineRuleError("不能处理其他角色的战利品");
  if (drop.locationId !== actor.locationId) throw new EngineRuleError("请先返回战利品所在地点");
  if (input.kind === "discard") {
    return [{ type: "LOOT_DISCARDED", actorId, payload: { dropId: drop.id }, reason: "明确放弃剩余战利品", importance: "B" }];
  }
  if (input.kind !== "claim") throw new EngineRuleError("未知战利品操作");
  if (drop.mode === "prompt" && input.all !== true) throw new EngineRuleError("确认拾取模式需整包领取");
  if (input.all !== undefined && typeof input.all !== "boolean") throw new EngineRuleError("领取全部选项不合法");
  const itemIds = input.all ? drop.items.map((item) => item.id) : checkedLootSelection(input.itemIds ?? [], "物品选择");
  const currencyIds = input.all ? Object.keys(drop.currencies) : checkedLootSelection(input.currencyIds ?? [], "币种选择");
  if (itemIds.length === 0 && currencyIds.length === 0) throw new EngineRuleError("请先选择待领取奖励");
  const items = itemIds.map((id) => {
    const item = drop.items.find((row) => row.id === id);
    if (!item) throw new EngineRuleError("部分物品已领取或不存在");
    return item;
  });
  for (const currencyId of currencyIds) {
    if (!Object.hasOwn(drop.currencies, currencyId)) throw new EngineRuleError("部分货币已领取或不存在");
  }
  const reason = "领取战利品";
  const events: ProposedEvent[] = [];
  // 旧存档可能已有超过单堆上限的整行。按当前和本批预计背包拆成可领取的事件，
  // 填满已有堆后再开新堆；所有行均完成校验后才返回整批事件。
  const stackSpace = new Map<string, { free: number[]; next: number }>();
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new EngineRuleError("战利品数量不合法");
    const definition = state.world.items.find((entry) => entry.id === item.itemId);
    if (!definition || definition.unique || !Number.isSafeInteger(definition.maxStack) || definition.maxStack < 1) {
      events.push(...buildAcquireEvents(state, actorId, item.itemId, item.quantity, reason));
      continue;
    }
    let space = stackSpace.get(item.itemId);
    if (!space) {
      space = { free: definition.maxStack > 1 ? actor.inventory
        .filter((slot) => slot.itemId === item.itemId && !slot.instanceId && slot.quantity < definition.maxStack)
        .map((slot) => definition.maxStack - slot.quantity) : [], next: 0 };
      stackSpace.set(item.itemId, space);
    }
    let remaining = item.quantity;
    while (remaining > 0) {
      const hasOpenStack = space.next < space.free.length;
      const capacity = hasOpenStack ? space.free[space.next] : definition.maxStack;
      const quantity = Math.min(remaining, capacity);
      events.push(...buildAcquireEvents(state, actorId, item.itemId, quantity, reason));
      if (hasOpenStack) {
        space.free[space.next] -= quantity;
        if (space.free[space.next] === 0) space.next += 1;
      } else if (quantity < definition.maxStack) space.free.push(definition.maxStack - quantity);
      remaining -= quantity;
    }
  }
  for (const currencyId of currencyIds) {
    const delta = drop.currencies[currencyId];
    events.push({
      type: "GOLD_CHANGED", actorId, payload: { currencyId, delta, reason, balanceAfter: (actor.currencies[currencyId] ?? 0) + delta },
      reason, importance: "B",
    });
  }
  events.push({
    type: "LOOT_CLAIMED", actorId, payload: { dropId: drop.id, itemIds: [...itemIds], currencyIds: [...currencyIds] },
    reason, importance: "A",
  });
  return events;
}
