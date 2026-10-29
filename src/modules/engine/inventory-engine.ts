/**
 * 物品与经济引擎：获得/消耗/装备/交易。
 * 所有操作先校验全部前置条件，再一次性产出事件——交易具备原子性
 * （金币扣除与物品交付要么同时成功，要么同时失败）。
 */

import { uuid } from "@/db/uuid";
import type { ItemDefinition, ProposedEvent, WorldDefinition } from "@/types";
import type { CharacterState, ItemInstance } from "@/types/character";
import type { GameState } from "./game-state";
import { formulaEvaluator } from "./formula/formula-evaluator";
import { priceFor, discountLabelOf } from "@/modules/economy/pricing";
import { favorabilityOf, rewardMultiplierOf } from "./favorability";

export class EngineRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineRuleError";
  }
}

function characterOf(state: GameState, id: string): CharacterState {
  const c = state.characters.get(id);
  if (!c) throw new EngineRuleError(`角色不存在：${id}`);
  return c;
}

function itemDefOf(state: GameState, itemId: string): ItemDefinition {
  const def = state.world.items.find((i) => i.id === itemId);
  if (!def) throw new EngineRuleError(`物品定义不存在：${itemId}`);
  return def;
}

function currencyIdOf(state: GameState): string {
  return state.world.currencies[0]?.id ?? "gold";
}

export function countInInventory(character: CharacterState, itemId: string): number {
  return character.inventory.filter((s) => s.itemId === itemId).reduce((sum, s) => sum + s.quantity, 0);
}

/**
 * 校验物品获得的前置合法性（角色、定义存在及数量范围合法）。
 * 注意：背包堆叠限制（maxStack）与槽位分堆逻辑由归约层 pplyEvent（ITEM_ACQUIRED）统一裁定与处理，
 * 避免在行动构建阶段因预计算状态与事务实际落地状态不一致而产生竞态。
 */
export function canAcquire(state: GameState, characterId: string, itemId: string, quantity: number): void {
  characterOf(state, characterId);
  itemDefOf(state, itemId);
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 10000) throw new EngineRuleError("数量必须为 1 到 10000 的整数");
}

export function buildAcquireEvents(
  state: GameState,
  characterId: string,
  itemId: string,
  quantity: number,
  source: string,
): ProposedEvent[] {
  canAcquire(state, characterId, itemId, quantity);
  const def = itemDefOf(state, itemId);
  return [
    {
      type: "ITEM_ACQUIRED",
      actorId: characterId,
      payload: { itemId, quantity, instanceId: uuid(), source },
      reason: source,
      importance: def.unique ? "S" : "A",
    },
  ];
}

export function buildRemoveEvents(
  state: GameState,
  characterId: string,
  itemId: string,
  quantity: number,
  reason: string,
): ProposedEvent[] {
  const c = characterOf(state, characterId);
  const have = countInInventory(c, itemId);
  if (have < quantity) throw new EngineRuleError(`物品不足：需要 ${quantity}，拥有 ${have}`);
  return [
    {
      type: "ITEM_REMOVED",
      actorId: characterId,
      payload: { itemId, quantity, reason },
      reason,
      importance: "A",
    },
  ];
}

/**
 * 构建使用物品事件。
 * 若批量使用（quantity > 1），消耗品效果（治疗/回复）按总量合并结算写入单条事件，
 * 减少事件风暴并在单一原子事务内落地；同时扣除对应数量的背包消耗品。
 */
export function buildUseItemEvents(
  state: GameState,
  characterId: string,
  itemId: string,
  quantity = 1,
): ProposedEvent[] {
  const c = characterOf(state, characterId);
  const def = itemDefOf(state, itemId);
  if (!def.consumable) throw new EngineRuleError(`${def.name} 不是消耗品`);
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new EngineRuleError("数量必须为正整数");
  if (countInInventory(c, itemId) < quantity) throw new EngineRuleError(`物品不足：${def.name}`);
  const events: ProposedEvent[] = [];
  for (const effect of def.useEffects ?? []) {
    if (effect.kind === "heal") {
      const amount = resolveAmount(effect.amount, c) * quantity;
      events.push({
        type: "CHARACTER_HEALED",
        actorId: characterId,
        payload: { targetId: characterId, amount, hpAfter: Math.min(c.maxHp, c.hp + amount) },
        reason: `使用 ${def.name}`,
        importance: "B",
      });
    } else if (effect.kind === "restoreMp") {
      const amount = resolveAmount(effect.amount, c) * quantity;
      events.push({
        type: "RESOURCE_RESTORED",
        actorId: characterId,
        payload: { targetId: characterId, resource: "mp", amount },
        reason: `使用 ${def.name}`,
        importance: "B",
      });
    } else if (effect.kind === "restoreStamina") {
      const amount = resolveAmount(effect.amount, c) * quantity;
      events.push({
        type: "RESOURCE_RESTORED",
        actorId: characterId,
        payload: { targetId: characterId, resource: "stamina", amount },
        reason: `使用 ${def.name}`,
        importance: "B",
      });
    } else if (effect.kind === "addStatus") {
      events.push({
        type: "STATUS_EFFECT_ADDED",
        actorId: characterId,
        payload: { characterId, effectId: effect.effectId, remainingTurns: effect.durationTurns ?? 0, skipNextActionTick: true },
        reason: `使用 ${def.name}`,
        importance: "B",
      });
    }
  }
  events.push({
    type: "ITEM_CONSUMED",
    actorId: characterId,
    payload: { itemId, quantity, effect: def.name },
    reason: `消耗 ${def.name}`,
    importance: "B",
  });
  return events;
}

function resolveAmount(amount: number | string, character: CharacterState): number {
  if (typeof amount === "number") return amount;
  // 表达式：仅允许 level/intelligence 等标识符与四则运算
  const scope: Record<string, number> = { level: character.level, ...character.finalAttributes };
  const value = simpleEval(amount, scope);
  return Math.max(0, Math.floor(value));
}

function simpleEval(expression: string, scope: Record<string, number>): number {
  // 复用受限公式求值器（语法层禁止任意代码）
  return formulaEvaluator.evaluate(expression, scope);
}

export function buildEquipEvents(
  state: GameState,
  characterId: string,
  itemId: string,
): ProposedEvent[] {
  const c = characterOf(state, characterId);
  const def = itemDefOf(state, itemId);
  if (!def.equipSlot) throw new EngineRuleError(`${def.name} 不是装备`);
  const slot = c.inventory.find((s) => s.itemId === itemId);
  if (!slot) throw new EngineRuleError(`背包中没有 ${def.name}`);
  const events: ProposedEvent[] = [];
  const current = c.equipment[def.equipSlot];
  if (current) {
    events.push({
      type: "ITEM_UNEQUIPPED",
      actorId: characterId,
      payload: { instanceId: current, itemId: itemIdOfInstance(state, current) ?? itemId, slot: def.equipSlot },
      reason: "腾出装备槽",
      importance: "B",
    });
  }
  events.push({
    type: "ITEM_EQUIPPED",
    actorId: characterId,
    payload: { instanceId: slot.instanceId ?? uuid(), itemId, slot: def.equipSlot },
    reason: `装备 ${def.name}`,
    importance: "B",
  });
  return events;
}

export function buildUnequipEvents(state: GameState, characterId: string, slot: string): ProposedEvent[] {
  const c = characterOf(state, characterId);
  const instanceId = c.equipment[slot];
  if (!instanceId) throw new EngineRuleError(`槽位 ${slot} 没有装备`);
  const itemId = itemIdOfInstance(state, instanceId);
  if (!itemId) throw new EngineRuleError("装备实例不存在");
  return [
    {
      type: "ITEM_UNEQUIPPED",
      actorId: characterId,
      payload: { instanceId, itemId, slot },
      reason: "卸下装备",
      importance: "B",
    },
  ];
}

function itemIdOfInstance(state: GameState, instanceId: string): string | undefined {
  return state.itemInstances.get(instanceId)?.itemId;
}

export interface TradeTerms {
  giveGold?: number;
  giveItems?: Array<{ itemId: string; quantity: number }>;
  receiveGold?: number;
  receiveItems?: Array<{ itemId: string; quantity: number }>;
}

/**
 * 交易定价接管（economy/pricing）：
 * 有交易对象且**买卖两侧每件物品都能定价**（priceFor 不返回 -1）时，
 * 按「基准价 × 好感折扣」覆写报价——买入侧（receiveItems）覆写 giveGold（玩家实付），
 * 卖出侧（giveItems）覆写 receiveGold（玩家实收）。
 * 任一物品没配价格（或混合「有价格 + 无价格」物品）→ 整笔不接管（返回 null），
 * 调用方沿用自报金额，避免半套价。纯金币/无物品交易没有定价依据，同样不接管。
 */
function priceTradeTerms(
  state: GameState,
  actorId: string,
  counterparty: string | undefined,
  terms: TradeTerms,
): { giveGold: number; receiveGold: number } | null {
  const giveItems = terms.giveItems ?? [];
  const receiveItems = terms.receiveItems ?? [];
  if (!counterparty || (giveItems.length === 0 && receiveItems.length === 0)) return null;

  let sellTotal = 0;
  for (const item of giveItems) {
    const price = priceFor(state, actorId, counterparty, item.itemId, item.quantity, "sell");
    if (price < 0) return null;
    sellTotal += price;
  }
  let buyTotal = 0;
  for (const item of receiveItems) {
    const price = priceFor(state, actorId, counterparty, item.itemId, item.quantity, "buy");
    if (price < 0) return null;
    buyTotal += price;
  }
  return {
    giveGold: receiveItems.length > 0 ? buyTotal : Math.max(0, Math.floor(terms.giveGold ?? 0)),
    receiveGold: giveItems.length > 0 ? sellTotal : Math.max(0, Math.floor(terms.receiveGold ?? 0)),
  };
}

/**
 * 交易：原子性保证。任一前置条件不满足即整体抛错，不产生任何事件。
 *
 * 定价：counterparty 存在且所有物品都配了 buyPrice/sellPrice 时，
 * 用 economy/pricing 覆写 giveGold / receiveGold 并在 reason 注明折扣文案
 * （如「与 老盐 交易（熟络价 · 85 折）」）；否则沿用调用方报价（向后兼容）。
 * 覆写后同样要重新校验「付得起」——付不起整体抛错、不产生任何事件。
 * 协商成交使用 useQuotedPrices，以遵守玩家确认的报价。
 */
export function buildTradeEvents(
  state: GameState,
  characterId: string,
  terms: TradeTerms,
  counterparty?: string,
  options?: { useQuotedPrices?: boolean },
): ProposedEvent[] {
  const c = characterOf(state, characterId);
  const other = counterparty ? state.characters.get(counterparty) : undefined;
  if (other?.id === characterId) throw new EngineRuleError("不能与自己交易");
  const currencyId = currencyIdOf(state);
  const events: ProposedEvent[] = [];
  // counterparty 传角色 id 时展示角色名（找不到则原样展示，向后兼容直接传名字的调用方）
  const counterpartyLabel = counterparty ? (state.characters.get(counterparty)?.name ?? counterparty) : undefined;
  const reason = counterpartyLabel ? `与 ${counterpartyLabel} 交易` : "交易";

  // ---- 定价接管（economy/pricing）：覆写 giveGold / receiveGold，reason 注明折扣文案 ----
  const priced = options?.useQuotedPrices ? null : priceTradeTerms(state, characterId, counterparty, terms);
  const giveGold = priced ? priced.giveGold : Math.max(0, Math.floor(terms.giveGold ?? 0));
  const receiveGold = priced ? priced.receiveGold : Math.max(0, Math.floor(terms.receiveGold ?? 0));
  const tradeReason = priced
    ? `${reason}（${discountLabelOf(rewardMultiplierOf(favorabilityOf(state, counterparty!, characterId)))}）`
    : reason;

  // ---- 前置校验（全部通过才继续；覆写后的金额同样要付得起，原子性不变）----
  if (giveGold > 0 && (c.currencies[currencyId] ?? 0) < giveGold) {
    throw new EngineRuleError("货币不足，交易取消（未发生任何变更）");
  }
  for (const item of terms.giveItems ?? []) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new EngineRuleError("交易物品数量必须为正整数");
    itemDefOf(state, item.itemId);
  }
  for (const item of terms.receiveItems ?? []) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1) throw new EngineRuleError("交易物品数量必须为正整数");
    itemDefOf(state, item.itemId);
  }
  const totals = (items: Array<{ itemId: string; quantity: number }>) => {
    const map = new Map<string, number>();
    for (const item of items) map.set(item.itemId, (map.get(item.itemId) ?? 0) + item.quantity);
    return map;
  };
  for (const [itemId, quantity] of totals(terms.giveItems ?? [])) {
    if (countInInventory(c, itemId) < quantity) throw new EngineRuleError(`物品不足：${itemId}，交易取消（未发生任何变更）`);
  }
  if (other) {
    if ((other.currencies[currencyId] ?? 0) < receiveGold) throw new EngineRuleError("交易对象货币不足，交易取消（未发生任何变更）");
    for (const [itemId, quantity] of totals(terms.receiveItems ?? [])) {
      if (countInInventory(other, itemId) < quantity) throw new EngineRuleError(`交易对象物品不足：${itemId}，交易取消（未发生任何变更）`);
    }
  }
  const transferItems = (from: CharacterState, to: CharacterState, items: Array<{ itemId: string; quantity: number }>) => {
    for (const [itemId, quantity] of totals(items)) {
      const definition = itemDefOf(state, itemId);
      let remaining = quantity;
      for (const slot of [...from.inventory].reverse()) {
        if (remaining === 0) break;
        if (slot.itemId !== itemId || slot.quantity !== 1 || (!slot.instanceId && !definition.unique && definition.maxStack > 1 && slot.durability === undefined)) continue;
        const instanceId = slot.instanceId ?? uuid();
        const importance = definition.unique ? "S" as const : "A" as const;
        events.push({ type: "ITEM_REMOVED", actorId: from.id, targetIds: [to.id], payload: { itemId, quantity: 1, instanceId, transferTo: to.id, reason: tradeReason }, reason: tradeReason, importance });
        events.push({ type: "ITEM_ACQUIRED", actorId: to.id, targetIds: [from.id], payload: { itemId, quantity: 1, instanceId, transferFrom: from.id, source: tradeReason }, reason: tradeReason, importance });
        remaining -= 1;
      }
      if (remaining > 0) {
        events.push(...buildRemoveEvents(state, from.id, itemId, remaining, tradeReason));
        events.push(...buildAcquireEvents(state, to.id, itemId, remaining, tradeReason));
      }
    }
  };

  // ---- 产出事件（同事务提交，要么全部生效要么全部回滚）----
  if (giveGold > 0) {
    events.push({
      type: "GOLD_CHANGED",
      actorId: characterId,
      payload: { currencyId, delta: -giveGold, reason: tradeReason, balanceAfter: (c.currencies[currencyId] ?? 0) - giveGold },
      reason: tradeReason,
      importance: "B",
    });
  }
  if (other) transferItems(c, other, terms.giveItems ?? []);
  else for (const item of terms.giveItems ?? []) events.push(...buildRemoveEvents(state, characterId, item.itemId, item.quantity, tradeReason));
  if (receiveGold > 0) {
    events.push({
      type: "GOLD_CHANGED",
      actorId: characterId,
      payload: { currencyId, delta: receiveGold, reason: tradeReason, balanceAfter: (c.currencies[currencyId] ?? 0) - giveGold + receiveGold },
      reason: tradeReason,
      importance: "B",
    });
  }
  if (other) transferItems(other, c, terms.receiveItems ?? []);
  else for (const item of terms.receiveItems ?? []) events.push(...buildAcquireEvents(state, characterId, item.itemId, item.quantity, tradeReason));
  if (other) {
    if (giveGold > 0) events.push({ type: "GOLD_CHANGED", actorId: other.id, payload: { currencyId, delta: giveGold, reason: tradeReason, balanceAfter: (other.currencies[currencyId] ?? 0) + giveGold }, reason: tradeReason, importance: "B" });
    if (receiveGold > 0) events.push({ type: "GOLD_CHANGED", actorId: other.id, payload: { currencyId, delta: -receiveGold, reason: tradeReason, balanceAfter: (other.currencies[currencyId] ?? 0) + giveGold - receiveGold }, reason: tradeReason, importance: "B" });
  }
  return events;
}

/** 直接放置物品实例到角色背包（初始化/NPC 生成用） */
export function grantInitialItems(character: CharacterState, items: Array<{ itemId: string; quantity: number }>, world?: WorldDefinition): void {
  for (const item of items) {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 10000) throw new EngineRuleError("初始物品数量必须为 1 到 10000 的整数");
    const definition = world?.items.find((entry) => entry.id === item.itemId);
    if (world && !definition) throw new EngineRuleError(`初始物品不存在：${item.itemId}`);
    const maxStack = definition?.unique ? 1 : Math.max(1, definition?.maxStack ?? item.quantity);
    let remaining = item.quantity;
    for (const slot of character.inventory) {
      if (slot.itemId !== item.itemId || slot.instanceId || slot.quantity >= maxStack) continue;
      const amount = Math.min(remaining, maxStack - slot.quantity);
      slot.quantity += amount;
      remaining -= amount;
      if (!remaining) break;
    }
    while (remaining > 0) {
      const amount = Math.min(remaining, maxStack);
      character.inventory.push({ itemId: item.itemId, quantity: amount });
      remaining -= amount;
    }
  }
}

export type { ItemInstance };
