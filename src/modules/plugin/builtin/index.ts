/**
 * 内置插件模块注册表（entry = "builtin:<key>"）。
 * 外链插件通过 manifest.entry 的 .js URL 动态导入（浏览器环境）。
 */

import type { PluginModule } from "@/types";
import { exampleAlchemyPack } from "./example-rule-pack";

export const BUILTIN_PLUGIN_MODULES: Record<string, PluginModule> = {
  "example-alchemy-pack": exampleAlchemyPack,
};

/** 可安装的内置插件 id（插件管理界面用） */
export function listBuiltinPluginIds(): string[] {
  return Object.keys(BUILTIN_PLUGIN_MODULES);
}

export { exampleAlchemyPack };
