import { uuid } from "@/db/uuid";
import type { GameEvent, ItemDefinition } from "@/types";
import type { GameState } from "../game-state";
import { requireCharacter, recalc } from "./reducer-utils";

export function applyInventoryEvent(state: GameState, event: GameEvent): boolean {
  const p = event.payload;
  switch (event.type) {
    case "ITEM_ADDED": {
      // AI 即兴新增物品定义（auto 层级）：幂等；与 world 双写 + 叠加层随快照持久化
      const itemId = String(p.itemId);
      if (!itemId || state.world.items.some((i) => i.id === itemId)) return true;
      const rarityRaw = String(p.rarity ?? "common");
      const rarity = (["common", "uncommon", "rare", "epic", "legendary", "unique"] as const).includes(
        rarityRaw as never,
      )
        ? (rarityRaw as ItemDefinition["rarity"])
        : "common";
      const item: ItemDefinition = {
        id: itemId,
        name: String(p.name),
        category: String(p.category ?? "杂物"),
        description: String(p.description ?? ""),
        rarity,
        weight: 0.5,
        maxStack: p.consumable === true ? 20 : 99,
        currencyId: state.world.currencies[0]?.id ?? "gold",
        unique: false,
        tradeable: true,
        droppable: true,
        consumable: p.consumable === true,
      };
      state.world = { ...state.world, items: [...state.world.items, item] };
      state.dynamicItems = [...state.dynamicItems, item];
      return true;
    }
    case "ITEM_ACQUIRED": {
      const ownerId = event.actorId;
      if (!ownerId) return true;
      const c = requireCharacter(state, ownerId);
      const itemId = String(p.itemId);
      const quantity = Number(p.quantity);
      if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
        throw new Error("applyEvents: 物品数量必须为 1 到 10000 的整数");
      }
      const def = state.world.items.find((i) => i.id === itemId);
      const maxStack = def?.maxStack ?? 99;
      const instanceId = String(p.instanceId ?? `${event.id}:item`);
      if (typeof p.transferFrom === "string") {
        const instance = state.itemInstances.get(instanceId);
        if (quantity !== 1 || !instance || instance.itemId !== itemId || instance.ownerId !== null) {
          throw new Error("applyEvents: 转移物品实例不存在或不匹配");
        }
        instance.ownerId = ownerId;
        instance.history.push({ eventId: event.id, note: `从 ${p.transferFrom} 接收`, at: state.worldTime });
        if (instance.history.length > 50) instance.history = instance.history.slice(-50);
        c.inventory.push({ itemId, instanceId, quantity: 1, ...(instance.durability === undefined ? {} : { durability: instance.durability }) });
        return true;
      }
      const stackable = !def?.unique && maxStack > 1;
      if (stackable) {
        let remaining = quantity;
        for (const slot of c.inventory) {
          if (slot.itemId !== itemId || slot.instanceId || slot.quantity >= maxStack) continue;
          const added = Math.min(remaining, maxStack - slot.quantity);
          slot.quantity += added;
          remaining -= added;
          if (remaining <= 0) break;
        }
        while (remaining > 0) {
          const added = Math.min(remaining, maxStack);
          c.inventory.push({ itemId, quantity: added });
          remaining -= added;
        }
      } else {
        // One independently equippable instance per non-stackable item. The first ID
        // remains the one recorded in the event; subsequent IDs are replay-stable.
        for (let i = 0; i < quantity; i++) {
          const id = i === 0 ? instanceId : `${instanceId}:item:${i}`;
          c.inventory.push({ itemId, instanceId: id, quantity: 1 });
          state.itemInstances.set(id, {
            id, itemId, worldId: state.worldId, timelineId: state.timelineId,
            ownerId, quantity: 1, sourceEventId: event.id, acquiredAt: state.worldTime,
            history: [{ eventId: event.id, note: "获得", at: state.worldTime }],
          });
        }
      }
      // 始终登记实例记录（装备卸下、唯一物品追踪依赖它）
      if (!stackable) return true;
      const inst = state.itemInstances.get(instanceId);
      if (inst) {
        inst.quantity += quantity;
        inst.history.push({ eventId: event.id, note: "追加", at: state.worldTime });
        if (inst.history.length > 50) inst.history = inst.history.slice(-50);
      } else {
        state.itemInstances.set(instanceId, {
          id: instanceId,
          itemId,
          worldId: state.worldId,
          timelineId: state.timelineId,
          ownerId,
          quantity,
          sourceEventId: event.id,
          acquiredAt: state.worldTime,
          history: [{ eventId: event.id, note: "获得", at: state.worldTime }],
        });
      }
      return true;
    }
    case "ITEM_REMOVED":
    case "ITEM_CONSUMED": {
      const ownerId = event.actorId;
      if (!ownerId) return true;
      const c = requireCharacter(state, ownerId);
      const itemId = String(p.itemId);
      const quantity = Number(p.quantity ?? 1);
      if (typeof p.transferTo === "string") {
        const instanceId = String(p.instanceId ?? "");
        if (!instanceId || quantity !== 1 || !state.characters.has(p.transferTo)) {
          throw new Error("applyEvents: 物品转移参数非法");
        }
        let slotIndex = c.inventory.findIndex((slot) => slot.itemId === itemId && slot.instanceId === instanceId && slot.quantity === 1);
        if (slotIndex < 0 && !state.itemInstances.has(instanceId)) {
          slotIndex = c.inventory.findIndex((slot) => slot.itemId === itemId && !slot.instanceId && slot.quantity === 1);
        }
        if (slotIndex < 0) throw new Error(`applyEvents: 转移物品不在背包中 ${itemId}`);
        const [slot] = c.inventory.splice(slotIndex, 1);
        let instance = state.itemInstances.get(instanceId);
        if (instance && (instance.ownerId !== ownerId || instance.itemId !== itemId || instance.quantity !== 1)) {
          throw new Error("applyEvents: 转移物品实例与持有者不匹配");
        }
        if (!instance) {
          instance = {
            id: instanceId, itemId, worldId: state.worldId, timelineId: state.timelineId, ownerId,
            quantity: 1, sourceEventId: event.id, acquiredAt: state.worldTime,
            history: [{ eventId: event.id, note: "旧库存实例化", at: state.worldTime }],
          };
          state.itemInstances.set(instanceId, instance);
        }
        if (instance.durability === undefined && slot.durability !== undefined) instance.durability = slot.durability;
        instance.ownerId = null;
        instance.history.push({ eventId: event.id, note: `转交 ${p.transferTo}`, at: state.worldTime });
        if (instance.history.length > 50) instance.history = instance.history.slice(-50);
        return true;
      }
      let remaining = quantity;
      let stackedRemoved = 0;
      for (let i = c.inventory.length - 1; i >= 0 && remaining > 0; i--) {
        const slot = c.inventory[i];
        if (slot.itemId !== itemId) continue;
        const take = Math.min(slot.quantity, remaining);
        slot.quantity -= take;
        remaining -= take;
        if (!slot.instanceId) stackedRemoved += take;
        else {
          const instance = state.itemInstances.get(slot.instanceId);
          if (instance) {
            instance.quantity -= take;
            if (instance.quantity <= 0) state.itemInstances.delete(instance.id);
          }
        }
        if (slot.quantity <= 0) {
          c.inventory.splice(i, 1);
        }
      }
      if (remaining > 0) throw new Error(`applyEvents: 物品数量不足 ${itemId}`);
      // 同步递减实例记录（按 itemId 找最后登记的实例）
      let toDecrement = stackedRemoved;
      const instanceSlots = new Set(c.inventory.map((s) => s.instanceId).filter(Boolean));
      const equipped = new Set(Object.values(c.equipment).filter(Boolean));
      const instances = [...state.itemInstances.values()].filter(
        (i) => i.itemId === itemId && i.ownerId === ownerId && !instanceSlots.has(i.id) && !equipped.has(i.id),
      );
      for (let i = instances.length - 1; i >= 0 && toDecrement > 0; i--) {
        const inst = instances[i];
        const take = Math.min(inst.quantity, toDecrement);
        inst.quantity -= take;
        toDecrement -= take;
        if (inst.quantity <= 0) state.itemInstances.delete(inst.id);
      }
      return true;
    }
    case "ITEM_EQUIPPED": {
      const c = requireCharacter(state, String(event.actorId));
      const instanceId = String(p.instanceId);
      const slot = String(p.slot);
      const previous = c.equipment[slot];
      if (previous) {
        const prevInstance = state.itemInstances.get(previous);
        const previousItemId = prevInstance?.itemId ?? String(p.itemId);
        c.inventory.push({ itemId: previousItemId, instanceId: previous, quantity: 1 });
      }
      if (!state.itemInstances.has(instanceId)) {
        // Initial and legacy inventories may contain an equipment stack without
        // instance IDs. Materialize exactly one item using the event's stable ID.
        const itemId = String(p.itemId);
        const stack = c.inventory.find((s) => s.itemId === itemId && !s.instanceId && s.quantity > 0);
        if (!stack) throw new Error(`applyEvents: 装备不在背包中 ${itemId}`);
        stack.quantity -= 1;
        if (stack.quantity === 0) c.inventory.splice(c.inventory.indexOf(stack), 1);
        const assigned = new Set([...c.inventory.map((s) => s.instanceId), ...Object.values(c.equipment)]);
        const tracked = [...state.itemInstances.values()].find((i) => i.itemId === itemId && i.ownerId === c.id && i.quantity > 0 && !assigned.has(i.id));
        if (tracked) {
          tracked.quantity -= 1;
          if (tracked.quantity === 0) state.itemInstances.delete(tracked.id);
        }
        state.itemInstances.set(instanceId, {
          id: instanceId, itemId, worldId: state.worldId,
          timelineId: state.timelineId, ownerId: c.id, quantity: 1, sourceEventId: event.id,
          acquiredAt: state.worldTime, history: [{ eventId: event.id, note: "装备", at: state.worldTime }],
        });
      }
      c.equipment[slot] = instanceId;
      c.inventory = c.inventory.filter((s) => s.instanceId !== instanceId);
      recalc(state, c);
      return true;
    }
    case "ITEM_UNEQUIPPED": {
      const c = requireCharacter(state, String(event.actorId));
      const instanceId = String(p.instanceId);
      const slot = String(p.slot);
      // 防御纵深（P1-1）：只有「该槽位确实装备着这个实例」才回收进背包，
      // 否则一次伪造的卸装事件就能凭空造物（AI 路径另有类型守卫，这里是最后一道闸）
      if (c.equipment[slot] === instanceId) {
        c.equipment[slot] = null;
        c.inventory.push({ itemId: String(p.itemId), instanceId, quantity: 1 });
      } else {
        console.warn(`[worldloom] 忽略无效的卸装事件：槽位 ${slot} 未装备实例 ${instanceId}`);
      }
      recalc(state, c);
      return true;
    }
    case "GOLD_CHANGED": {
      const c = requireCharacter(state, String(event.actorId));
      const currencyId = String(p.currencyId);
      const delta = Number(p.delta);
      const before = c.currencies[currencyId] ?? 0;
      const after = before + delta;
      if (after < 0) throw new Error(`applyEvents: 货币不足 ${currencyId}`);
      c.currencies[currencyId] = after;
      return true;
    }
    case "ITEM_CRAFTED":
    case "SERVICE_FEE_PAID":
      return true;
    case "ITEM_DURABILITY_CHANGED": {
      const instanceId = String(p.itemInstanceId);
      const instance = state.itemInstances.get(instanceId);
      if (instance) {
        instance.durability = Math.max(0, Number(p.durabilityAfter ?? 0));
        if (instance.ownerId) {
          const owner = state.characters.get(instance.ownerId);
          if (owner) recalc(state, owner);
        }
      }
      return true;
    }
    case "ITEM_REPAIRED": {
      const instanceId = String(p.itemInstanceId);
      const instance = state.itemInstances.get(instanceId);
      if (instance) {
        instance.durability = instance.maxDurability ?? 100;
        if (instance.ownerId) {
          const owner = state.characters.get(instance.ownerId);
          if (owner) recalc(state, owner);
        }
      }
      return true;
    }
    default:
      return false;
  }
}

