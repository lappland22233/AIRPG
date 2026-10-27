import { deepClone } from "@/db/clone";
import type { GameEvent, JsonSchema } from "@/types";
import type { LootDrop } from "@/types/loot";
import type { EventTypeDefinition } from "./event-catalog";
import type { GameState } from "./game-state";

const id: JsonSchema = { type: "string", minLength: 1 };
const ids: JsonSchema = { type: "array", items: id };
const dropSchema: JsonSchema = {
  type: "object",
  properties: {
    id, combatId: id, sourceNpcId: id, recipientId: id, locationId: id,
    mode: { type: "string", enum: ["prompt", "manual"] },
    createdAtWorldTime: { type: "number" },
    currencies: { type: "object", additionalProperties: true },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: { id, itemId: id, quantity: { type: "integer", minimum: 1 } },
        required: ["id", "itemId", "quantity"], additionalProperties: false,
      },
    },
  },
  required: ["id", "combatId", "sourceNpcId", "recipientId", "locationId", "mode", "createdAtWorldTime", "currencies", "items"],
  additionalProperties: false,
};

export const LOOT_EVENT_TYPES: EventTypeDefinition[] = [
  {
    type: "LOOT_DROPPED", description: "战斗奖励留在原地点等待领取",
    payloadSchema: { type: "object", properties: { drop: dropSchema }, required: ["drop"], additionalProperties: false },
    importance: "A", defaultTier: "restricted",
  },
  {
    type: "LOOT_CLAIMED", description: "领取战利品中的指定行与币种",
    payloadSchema: {
      type: "object", properties: { dropId: id, itemIds: ids, currencyIds: ids },
      required: ["dropId", "itemIds", "currencyIds"], additionalProperties: false,
    },
    importance: "A", defaultTier: "restricted",
  },
  {
    type: "LOOT_DISCARDED", description: "明确放弃待领取战利品",
    payloadSchema: { type: "object", properties: { dropId: id }, required: ["dropId"], additionalProperties: false },
    importance: "B", defaultTier: "restricted",
  },
];

/** 用于归约与导入校验；对象字典内的数值需显式验证。 */
export function isLootDrop(value: unknown): value is LootDrop {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const drop = value as Record<string, unknown>;
  if (!["id", "combatId", "sourceNpcId", "recipientId", "locationId"].every((key) => typeof drop[key] === "string" && drop[key] !== "")) return false;
  if (drop.mode !== "prompt" && drop.mode !== "manual") return false;
  if (typeof drop.createdAtWorldTime !== "number" || !Number.isFinite(drop.createdAtWorldTime)) return false;
  if (!drop.currencies || typeof drop.currencies !== "object" || Array.isArray(drop.currencies)) return false;
  if (!Object.entries(drop.currencies).every(([key, amount]) => key !== "" && typeof amount === "number" && Number.isFinite(amount) && amount > 0)) return false;
  if (!Array.isArray(drop.items)) return false;
  const seen = new Set<string>();
  for (const raw of drop.items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const item = raw as Record<string, unknown>;
    if (typeof item.id !== "string" || !item.id || seen.has(item.id) || typeof item.itemId !== "string" || !item.itemId) return false;
    if (typeof item.quantity !== "number" || !Number.isSafeInteger(item.quantity) || item.quantity < 1) return false;
    seen.add(item.id);
  }
  return drop.items.length > 0 || Object.keys(drop.currencies).length > 0;
}

export function checkedLootSelection(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !id)) throw new Error(`${label}格式不合法`);
  const list = value as string[];
  if (new Set(list).size !== list.length) throw new Error(`${label}含重复选择`);
  return list;
}

/** 仅归约待领取清单；财产变更由同一事务内的核心事件负责。 */
export function applyLootEvent(state: GameState, event: GameEvent): boolean {
  if (event.type === "LOOT_DROPPED") {
    const drop = event.payload.drop;
    if (!isLootDrop(drop)) throw new Error("战利品掉落包不合法");
    if (event.actorId !== drop.recipientId) throw new Error("掉落包领取者与事件角色不一致");
    if (state.pendingLoot.has(drop.id)) throw new Error("战利品掉落包已存在");
    state.pendingLoot.set(drop.id, deepClone(drop));
    return true;
  }
  if (event.type !== "LOOT_CLAIMED" && event.type !== "LOOT_DISCARDED") return false;
  const dropId = String(event.payload.dropId ?? "");
  const drop = state.pendingLoot.get(dropId);
  if (!drop) throw new Error("战利品已领取、放弃或不存在");
  if (event.actorId !== drop.recipientId) throw new Error("不能处理其他角色的战利品");
  if (event.type === "LOOT_DISCARDED") {
    state.pendingLoot.delete(dropId);
    return true;
  }
  const itemIds = checkedLootSelection(event.payload.itemIds, "物品选择");
  const currencyIds = checkedLootSelection(event.payload.currencyIds, "币种选择");
  if (itemIds.length === 0 && currencyIds.length === 0) throw new Error("没有选择待领取奖励");
  if (itemIds.some((id) => !drop.items.some((item) => item.id === id)) || currencyIds.some((id) => !Object.hasOwn(drop.currencies, id))) {
    throw new Error("部分战利品已领取或不存在");
  }
  if (drop.mode === "prompt" && (itemIds.length !== drop.items.length || currencyIds.length !== Object.keys(drop.currencies).length)) {
    throw new Error("确认拾取模式需整包领取");
  }
  const selected = new Set(itemIds);
  const remaining = deepClone(drop);
  remaining.items = remaining.items.filter((item) => !selected.has(item.id));
  for (const currencyId of currencyIds) delete remaining.currencies[currencyId];
  if (remaining.items.length === 0 && Object.keys(remaining.currencies).length === 0) state.pendingLoot.delete(dropId);
  else state.pendingLoot.set(dropId, remaining);
  return true;
}
