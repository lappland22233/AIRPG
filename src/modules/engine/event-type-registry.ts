/**
 * 事件类型注册表：核心目录 + 插件注册（预留）。
 * 所有事件（含插件事件）必须在此登记 Schema，否则结算时拒绝。
 */

import type { EventPermissionTier, Importance, JsonSchema } from "@/types";
import { CORE_EVENT_TYPES, findCoreEventType, type EventTypeDefinition } from "./event-catalog";

export class EventTypeRegistry {
  private readonly types = new Map<string, EventTypeDefinition>();

  constructor() {
    for (const def of CORE_EVENT_TYPES) this.types.set(def.type, def);
  }

  /** 注册事件类型（核心初始化或插件，需 permission: eventType:register） */
  register(def: EventTypeDefinition, options: { override?: boolean } = {}): void {
    if (this.types.has(def.type) && !options.override) {
      throw new Error(`事件类型已存在：${def.type}`);
    }
    this.types.set(def.type, def);
  }

  get(type: string): EventTypeDefinition | undefined {
    return this.types.get(type) ?? findCoreEventType(type);
  }

  has(type: string): boolean {
    return this.types.has(type);
  }

  /** 反注册（插件停用/卸载时回滚） */
  unregister(type: string): void {
    this.types.delete(type);
  }

  list(): EventTypeDefinition[] {
    return [...this.types.values()];
  }

  tierOf(type: string): EventPermissionTier {
    return this.get(type)?.defaultTier ?? "restricted";
  }

  importanceOf(type: string): Importance {
    return this.get(type)?.importance ?? "B";
  }

  schemaOf(type: string): JsonSchema | undefined {
    return this.get(type)?.payloadSchema;
  }
}

export const eventTypeRegistry = new EventTypeRegistry();
