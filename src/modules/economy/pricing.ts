/**
 * 交易定价（纯函数）：基准价取 ItemDefinition.buyPrice / sellPrice，
 * 再按「NPC 对玩家的好感度」档位倍率打折（倍率方向：好感高 → 玩家得利）。
 *
 * 公式（mult = rewardMultiplierOf(favorabilityOf(state, counterpartyId, actorId))）：
 * - 买入（玩家付钱）：cost = Math.round(buyPrice × quantity × (2 - mult))
 *   mult 1.35 → 玩家实付 65%（便宜 35%）；mult 0.7 → 玩家实付 130%（加价 30%）
 * - 卖出（玩家收钱）：gain = Math.round(sellPrice × quantity × mult)
 *   mult 1.35 → 玩家多收 35%
 *
 * 返回 -1 表示「不接管」（物品没配价格 / 无交易对象），调用方应沿用自报金额。
 */

import type { ItemDefinition } from "@/types";
import {
  FAVORABILITY_TIERS,
  favorabilityOf,
  rewardMultiplierOf,
  type FavorabilitySource,
} from "@/modules/relations/favorability";

/**
 * 定价所需最小状态（与 favorability 一致的结构化风格，不绑定引擎 GameState）。
 * GameState 满足该结构，可直接传入。
 */
export interface PricingSource extends FavorabilitySource {
  world: { items: readonly ItemDefinition[] };
}

/** 交易方向：buy = 玩家买入（付钱），sell = 玩家卖出（收钱） */
export type TradeSide = "buy" | "sell";

/**
 * 单件物品的交易总价（含好感度折扣）。
 *
 * @returns 总价（≥0）；-1 表示「不接管」——物品没配对应价格（buyPrice/sellPrice）
 *          或无交易对象（counterpartyId 缺失 / 查不到该角色），调用方沿用自报金额。
 */
export function priceFor(
  state: PricingSource,
  actorId: string,
  counterpartyId: string | undefined,
  itemId: string,
  quantity: number,
  side: TradeSide,
): number {
  // 无交易对象 → 不接管
  if (!counterpartyId) return -1;
  if (!state.characters.has(counterpartyId)) return -1;

  const def = state.world.items.find((i) => i.id === itemId);
  const base = side === "buy" ? def?.buyPrice : def?.sellPrice;
  // 没配价格 → 不接管（buyPrice/sellPrice 均为可选字段）
  if (base === undefined) return -1;

  // 好感方向：NPC（counterparty）对玩家（actor）的好感
  const mult = rewardMultiplierOf(favorabilityOf(state, counterpartyId, actorId));
  // 买入端玩家得利体现在「少付」：factor = 2 - mult；卖出端直接按 mult 多收
  let factor = side === "buy" ? 2 - mult : mult;

  // 地点宏观状态物价倍率（如封城/隔离导致价格上涨）
  const counterparty = state.characters.get(counterpartyId);
  if (counterparty?.locationId && (state as any).locationRuntime) {
    const locRt = (state as any).locationRuntime.get(counterparty.locationId);
    if (locRt?.priceMultiplier && locRt.priceMultiplier > 0) {
      factor *= locRt.priceMultiplier;
    }
  }

  return Math.round(base * quantity * factor);
}

/**
 * 折扣文案（交易 reason 用），如「熟络价 · 85 折」。
 * 折数 = 买入端实付比例 (2 - mult) × 100（mult 1.15 → 85 折）；
 * mult 1（平常价）直接标「原价」，不写「100 折」。
 */
export function discountLabelOf(mult: number): string {
  const tier = FAVORABILITY_TIERS.find((t) => t.rewardMultiplier === mult);
  const tierLabel = tier ? `${tier.label}价` : "一般价";
  if (mult === 1) return `${tierLabel} · 原价`;
  return `${tierLabel} · ${Math.round((2 - mult) * 100)} 折`;
}
