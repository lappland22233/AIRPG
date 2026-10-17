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
 * lootRules 接线（范围控制降级）：auto / prompt / manual 三档本次都按 auto 自动掉落并入包，
 * prompt/manual 仅在 reason 注明「战利品已自动拾取」（拾取确认 UI 状态机未实现，
 * 见 docs/known-limitations.md「引擎与状态」）。
 */

import { uuid } from "@/db/uuid";
import type { ProposedEvent } from "@/types";
import type { GameState } from "./game-state";
import { EngineRuleError } from "./inventory-engine";
import { favorabilityOf, rewardMultiplierOf } from "@/modules/relations/favorability";

/**
 * 击败 NPC 后的掉落：掉其持有的物品与货币，按 NPC 对玩家的好感度加成。
 * 空背包且零货币的 NPC 返回空数组（不产生任何事件）。
 */
export function buildLootEvents(state: GameState, defeatedNpcId: string, victorId: string): ProposedEvent[] {
  const defeated = state.characters.get(defeatedNpcId);
  if (!defeated) throw new EngineRuleError(`角色不存在：${defeatedNpcId}`);
  const victor = state.characters.get(victorId);
  if (!victor) throw new EngineRuleError(`角色不存在：${victorId}`);

  const mult = rewardMultiplierOf(favorabilityOf(state, defeatedNpcId, victorId));
  const lootRules = state.world.ruleset.combat.lootRules;
  // 加成文案只在 mult !== 1 时注明；prompt/manual 降级为自动拾取并注明
  const bonusText = mult !== 1 ? `（好感加成 ×${mult}）` : "";
  const autoText = lootRules === "auto" ? "" : "，战利品已自动拾取";
  const reason = `战利品${bonusText}${autoText}`;

  const events: ProposedEvent[] = [];

  // ---- 货币：round(持有 × mult) 给胜者，源 NPC 清零；金额为 0 不产事件 ----
  for (const [currencyId, balance] of Object.entries(defeated.currencies)) {
    if (!(balance > 0)) continue;
    const delta = Math.round(balance * mult);
    if (delta <= 0) continue;
    events.push({
      type: "GOLD_CHANGED",
      actorId: victorId,
      targetIds: [defeatedNpcId],
      // balanceAfter 为落账后余额（多币种各自独立；胜者同币种多次掉落时以归约器记账为准）
      payload: { currencyId, delta, reason, balanceAfter: (victor.currencies[currencyId] ?? 0) + delta },
      reason,
      importance: "B",
    });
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
    events.push({
      type: "ITEM_ACQUIRED",
      actorId: victorId,
      targetIds: [defeatedNpcId],
      payload: { itemId, quantity: amount, instanceId: uuid(), source: reason },
      reason,
      importance: "A",
    });
    events.push({
      type: "ITEM_REMOVED",
      actorId: defeatedNpcId,
      targetIds: [victorId],
      payload: { itemId, quantity: held, reason },
      reason,
      importance: "A",
    });
  }
  return events;
}
