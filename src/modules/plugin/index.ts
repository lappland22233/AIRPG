/**
 * plugin 模块出口：manifest、权限门面、扩展点 UI 注册表、命名空间存储与生命周期管理器。
 */

export { parseManifest, satisfies, parseVersion, compareVersions, VALID_PERMISSIONS } from "./manifest";
export type { ManifestParseResult } from "./manifest";
export { createPluginApi, PluginPermissionError, EXTENSION_PERMISSION } from "./plugin-api";
export { createPluginStorage, listLegacyPluginData } from "./plugin-storage";
export { PluginManager, pluginManager, FAILURE_THRESHOLD } from "./plugin-manager";
export type { PluginDiagnostics } from "./plugin-manager";
export {
  registerUiPanel,
  unregisterUiPanel,
  listUiPanels,
  registerDebugTab,
  unregisterDebugTab,
  listDebugTabs,
  registerPluginComponent,
  unregisterPluginComponent,
  getPluginComponent,
} from "./ui-registry";
export { executePluginDataMigration, sanitizePluginDataForExport } from "./plugin-migration";
export { BUILTIN_PLUGIN_MODULES, listBuiltinPluginIds } from "./builtin";
