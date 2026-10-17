/**
 * 行动类型注册表：核心行动 + 插件行动（预留）。
 * 行动类型的 execute 必须是纯函数：读 ctx、产出 ProposedEvent[]，不得直接改状态。
 */

import type { ActionExecuteContext, ActionExecuteInput, ActionTypeDefinition, ProposedEvent } from "@/types";
import { uuid } from "@/db/uuid";

export class ActionTypeRegistry {
  private readonly types = new Map<string, ActionTypeDefinition>();

  register(def: ActionTypeDefinition, options: { override?: boolean } = {}): void {
    if (this.types.has(def.type) && !options.override) {
      throw new Error(`行动类型已存在：${def.type}`);
    }
    this.types.set(def.type, def);
  }

  get(type: string): ActionTypeDefinition | undefined {
    return this.types.get(type);
  }

  has(type: string): boolean {
    return this.types.has(type);
  }

  /** 反注册（插件停用/卸载时回滚） */
  unregister(type: string): void {
    this.types.delete(type);
  }

  list(): ActionTypeDefinition[] {
    return [...this.types.values()];
  }

  /** 结算：调用行动类型（插件行动同样在此执行，异常向上传播由管道捕获） */
  execute(
    type: string,
    input: ActionExecuteInput,
    ctx: ActionExecuteContext,
  ): ProposedEvent[] {
    const def = this.types.get(type);
    if (!def) throw new Error(`未登记的行动类型：${type}`);
    return def.execute(input, ctx);
  }
}

export const actionTypeRegistry = new ActionTypeRegistry();

/** 构造 ProposedEvent 的便捷函数 */
export function propose(
  type: string,
  payload: Record<string, unknown>,
  options: { actorId?: string; targetIds?: string[]; reason: string; importance: ProposedEvent["importance"] },
): ProposedEvent {
  return {
    type,
    actorId: options.actorId,
    targetIds: options.targetIds ?? [],
    payload,
    reason: options.reason,
    importance: options.importance,
  };
}

export { uuid };
