/**
 * 插件命名空间存储：键以 pluginId 隔离，随存档导出/导入。
 */

import type { PluginStorage } from "@/types";
import { pluginDataRepository, pluginDataId } from "@/db/repositories/plugin-data-repository";

export function createPluginStorage(pluginId: string): PluginStorage {
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const record = await pluginDataRepository.get(pluginDataId(pluginId, key));
      return record?.value as T | undefined;
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      await pluginDataRepository.put({
        id: pluginDataId(pluginId, key),
        pluginId,
        key,
        value,
        updatedAt: Date.now(),
      });
    },
    async delete(key: string): Promise<void> {
      await pluginDataRepository.delete(pluginDataId(pluginId, key));
    },
    async keys(): Promise<string[]> {
      return (await pluginDataRepository.byPlugin(pluginId)).map((r) => r.key);
    },
  };
}
