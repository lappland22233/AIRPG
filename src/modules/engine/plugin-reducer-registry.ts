/**
 * 插件事件归约器注册表。
 * 核心事件由 game-state 的 applyEvent 处理；PLUGIN: 前缀事件在此查找插件提供的归约器。
 * 未登记的 PLUGIN 事件被忽略（降级加载：缺少插件的存档仍可读）。
 */

import type { Disposable, GameEvent } from "@/types";
import type { GameState } from "./game-state";

export type PluginEventReducer = (state: GameState, event: GameEvent) => void;

const reducers = new Map<string, PluginEventReducer>();

export function registerPluginEventReducer(type: string, reducer: PluginEventReducer): Disposable {
  reducers.set(type, reducer);
  return {
    dispose() {
      reducers.delete(type);
    },
  };
}

export function getPluginEventReducer(type: string): PluginEventReducer | undefined {
  return reducers.get(type);
}

export function hasPluginEventReducer(type: string): boolean {
  return reducers.has(type);
}

export function listPluginEventReducers(): string[] {
  return [...reducers.keys()];
}
