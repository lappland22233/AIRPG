/**
 * 插件 UI 注册表：UI 面板、调试标签与组件映射。
 * 插件只提供 componentKey；宿主组件从 component 注册表解析（内置插件在 setup 时注册其组件）。
 */

import type { Component } from "vue";
import type { DebugTabDefinition, Disposable, UiPanelDefinition } from "@/types";

const panels = new Map<string, UiPanelDefinition>();
const debugTabs = new Map<string, DebugTabDefinition>();
const components = new Map<string, Component>();

export function registerUiPanel(def: UiPanelDefinition): Disposable {
  panels.set(def.id, def);
  return { dispose: () => void panels.delete(def.id) };
}

export function unregisterUiPanel(id: string): void {
  panels.delete(id);
}

export function listUiPanels(location?: UiPanelDefinition["location"]): UiPanelDefinition[] {
  const all = [...panels.values()];
  return location ? all.filter((p) => p.location === location) : all;
}

export function registerDebugTab(def: DebugTabDefinition): Disposable {
  debugTabs.set(def.id, def);
  return { dispose: () => void debugTabs.delete(def.id) };
}

export function unregisterDebugTab(id: string): void {
  debugTabs.delete(id);
}

export function listDebugTabs(): DebugTabDefinition[] {
  return [...debugTabs.values()];
}

/** 注册插件组件（componentKey → Vue 组件） */
export function registerPluginComponent(key: string, component: Component): Disposable {
  components.set(key, component);
  return { dispose: () => void components.delete(key) };
}

export function unregisterPluginComponent(key: string): void {
  components.delete(key);
}

export function getPluginComponent(key: string): Component | undefined {
  return components.get(key);
}

export function listPluginComponents(): string[] {
  return [...components.keys()];
}
