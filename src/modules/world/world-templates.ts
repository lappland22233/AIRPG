/**
 * 世界模板注册表：内置模板 + 插件注册模板（阶段 7）。
 */

import type { WorldTemplate } from "@/types";
import { grayHarborTemplate } from "./templates/gray-harbor";
import { longSummerTemplate } from "./templates/long-summer";
import { neonAbyssTemplate } from "./templates/neon-abyss";
import { saltRoadTemplate } from "./templates/salt-road";
import { starFrontierTemplate } from "./templates/star-frontier";

export const BUILTIN_TEMPLATES: WorldTemplate[] = [
  grayHarborTemplate,
  neonAbyssTemplate,
  starFrontierTemplate,
  saltRoadTemplate,
  longSummerTemplate,
];

const pluginTemplates = new Map<string, WorldTemplate>();

/** 插件注册世界模板（需 worldTemplate:register 权限） */
export function registerWorldTemplate(template: WorldTemplate): void {
  pluginTemplates.set(template.id, template);
}

export function unregisterWorldTemplate(id: string): void {
  pluginTemplates.delete(id);
}

/** 全部可用模板（内置 + 插件） */
export function listTemplates(): WorldTemplate[] {
  return [...BUILTIN_TEMPLATES, ...pluginTemplates.values()];
}

export function findTemplate(id: string): WorldTemplate | undefined {
  return BUILTIN_TEMPLATES.find((t) => t.id === id) ?? pluginTemplates.get(id);
}
