/**
 * 行动校验器：回合管道第 1-6 步（格式/角色/目标/地点权限/资源）。
 * 结算（第 6 步之后）由行动类型 execute 与规则公式完成。
 */

import type { ActionRejection, ActionRejectionReason, GameAction } from "@/types";
import type { GameState } from "./game-state";
import { actionTypeRegistry } from "./action-type-registry";
import { validateAgainstSchema } from "./schema-validator";
import { countInInventory } from "./inventory-engine";
import { evaluateCondition } from "./quest-engine";
import { privateSceneBlocksEntry } from "./private-scene";

export type ValidationOutcome = { ok: true } | ({ ok: false } & ActionRejection);

function reject(reason: ActionRejectionReason, detail: string): ValidationOutcome {
  return { ok: false, reason, detail };
}

export function validateAction(action: GameAction, state: GameState): ValidationOutcome {
  // 1. 行动格式：类型已登记 + 参数符合 Schema
  const def = actionTypeRegistry.get(action.type);
  if (!def) return reject("unknown_action_type", `未登记的行动类型：${action.type}`);
  const schemaCheck = validateAgainstSchema(action.parameters, def.parameterSchema);
  if (!schemaCheck.ok) {
    return reject("invalid_parameters", `参数不合法：${schemaCheck.errors.join("；")}`);
  }

  // 2. 角色存在
  const actor = state.characters.get(action.actorId);
  if (!actor) return reject("actor_not_found", `角色不存在：${action.actorId}`);

  // 3. 角色存活且可行动
  if (!actor.alive) return reject("actor_dead", `${actor.name} 已死亡，无法行动`);
  if (actor.actionState === "incapacitated") {
    return reject("actor_unavailable", `${actor.name} 当前无法行动`);
  }

  // 4. 目标存在
  for (const targetId of action.targetIds) {
    if (!state.characters.has(targetId) && !state.world.locations.some((l) => l.id === targetId)) {
      return reject("target_not_found", `目标不存在：${targetId}`);
    }
  }

  // 5. 地点/距离/权限/前置条件（按行动类型的通用约束）
  if (!actor.locationId) return reject("location_forbidden", "角色不在任何地点");
  if (action.type === "move") {
    const to = String(action.parameters.toLocationId ?? "");
    const target = state.world.locations.find((l) => l.id === to);
    if (!target) return reject("target_not_found", `地点不存在：${to}`);
    if (privateSceneBlocksEntry(state, to, actor.id)) return reject("location_forbidden", "私人场景暂不允许进入");
    const links = state.world.connections.filter(
      (c) =>
        (c.fromId === actor.locationId && c.toId === to) ||
        (c.bidirectional && c.fromId === to && c.toId === actor.locationId),
    );
    if (links.length === 0) return reject("target_unreachable", `没有通往 ${target.name} 的路线`);
    // 进入条件：目标地点声明的条件必须全部满足
    for (const cond of target.enterConditions ?? []) {
      if (!evaluateCondition(cond, state, actor.id)) {
        return reject("precondition_failed", `进入条件未满足，无法前往：${target.name}`);
      }
    }
    // 通行条件：任一连接的全部条件满足即可通行（多路时留有余地）
    const passable = links.some((link) =>
      (link.conditions ?? []).every((cond) => evaluateCondition(cond, state, actor.id)),
    );
    if (!passable) return reject("precondition_failed", `通行条件未满足，无法前往：${target.name}`);
  }

  // 6. 物品/资源/行动点（详细消耗在 execute 内复核，此处做快速失败）
  if (action.type === "use_item" || action.type === "equip") {
    const itemId = String(action.parameters.itemId ?? "");
    if (countInInventory(actor, itemId) <= 0) {
      return reject("missing_item", `背包中没有物品：${itemId}`);
    }
  }
  if (action.type === "trade") {
    const giveItems = (action.parameters.giveItems as Array<{ itemId: string; quantity: number }>) ?? [];
    for (const item of giveItems) {
      if (countInInventory(actor, item.itemId) < item.quantity) {
        return reject("missing_item", `物品不足：${item.itemId}`);
      }
    }
    const giveGold = Number(action.parameters.giveGold ?? 0);
    const currencyId = state.world.currencies[0]?.id ?? "gold";
    if (giveGold > (actor.currencies[currencyId] ?? 0)) {
      return reject("insufficient_resource", "货币不足");
    }
  }

  return { ok: true };
}
