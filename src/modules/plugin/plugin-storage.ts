/**
 * 插件存储按世界隔离。未传世界 ID 的旧 API 仅使用当前打开的世界，
 * 新插件可通过 forWorld 显式选取命名空间。
 */

import type { PluginStorage } from "@/types";
import type { WorldId } from "@/types/common";
import type { PluginDataRecord } from "@/types/plugin";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import { deepClone } from "@/db/clone";
import { PLUGIN_DATA_LIMITS, pluginDataSize } from "./storage-limits";
import {
  pluginDataRepository,
  pluginDataId,
  legacyPluginDataId,
} from "@/db/repositories/plugin-data-repository";

let activeWorldId: WorldId | undefined;

export function setActivePluginWorld(worldId: WorldId | undefined): void {
  activeWorldId = worldId;
}

export function getActivePluginWorld(): WorldId | undefined {
  return activeWorldId;
}

function scopedStorage(pluginId: string, worldId: WorldId, getDataSchemaVersion?: () => number): PluginStorage {
  const id = (key: string) => pluginDataId(worldId, pluginId, key);
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const record = await pluginDataRepository.get(id(key));
      return record?.value as T | undefined;
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      if (!key || key.length > PLUGIN_DATA_LIMITS.maxKeyLength) throw new Error("插件数据键为空或过长");
      if (pluginDataSize(value) > PLUGIN_DATA_LIMITS.maxValueBytes) throw new Error("插件数据值超过大小限制");
      const record: PluginDataRecord = {
        id: id(key),
        pluginId,
        key,
        worldId,
        dataSchemaVersion: getDataSchemaVersion ? getDataSchemaVersion() : 1,
        value,
        updatedAt: Date.now(),
      };
      await runInTransaction(["pluginData"], "readwrite", async (tx) => {
        const store = tx.objectStore("pluginData");
        const records = await requestToPromise(store.index("worldId").getAll(worldId) as IDBRequest<PluginDataRecord[]>);
        const next = [...records.filter((old) => old.id !== record.id), record];
        if (new Set(next.map((item) => item.pluginId)).size > PLUGIN_DATA_LIMITS.maxPlugins ||
            next.length > PLUGIN_DATA_LIMITS.maxTotalKeys ||
            next.filter((item) => item.pluginId === pluginId).length > PLUGIN_DATA_LIMITS.maxKeysPerPlugin ||
            next.reduce((sum, item) => sum + pluginDataSize(item.value), 0) > PLUGIN_DATA_LIMITS.maxTotalBytes) {
          throw new Error("插件数据超过存档导入限额");
        }
        store.put(deepClone(record));
      });
    },
    async delete(key: string): Promise<void> {
      await pluginDataRepository.delete(id(key));
    },
    async keys(): Promise<string[]> {
      return (await pluginDataRepository.byWorldAndPlugin(worldId, pluginId)).map((record) => record.key);
    },
    forWorld: (nextWorldId) => scopedStorage(pluginId, nextWorldId, getDataSchemaVersion),
  };
}

export function createPluginStorage(pluginId: string, getDataSchemaVersion?: () => number): PluginStorage {
  const current = (): PluginStorage | undefined => activeWorldId ? scopedStorage(pluginId, activeWorldId, getDataSchemaVersion) : undefined;
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      return current()?.get<T>(key);
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      const storage = current();
      if (!storage) throw new Error("插件存储需要活动世界，请使用 storage.forWorld(worldId)");
      await storage.set(key, value);
    },
    async delete(key: string): Promise<void> {
      await current()?.delete(key);
    },
    async keys(): Promise<string[]> {
      return current()?.keys() ?? [];
    },
    forWorld: (worldId) => scopedStorage(pluginId, worldId, getDataSchemaVersion),
  };
}

/** 把旧全局命名空间复制到用户选定的世界；冲突时整批失败且旧值保留。 */
export async function copyLegacyPluginDataToWorld(pluginId: string, worldId: WorldId): Promise<number> {
  const legacy = await pluginDataRepository.legacyByPlugin(pluginId);
  const target = await pluginDataRepository.byWorldAndPlugin(worldId, pluginId);
  const targetKeys = new Set(target.map((record) => record.key));
  const collisions = legacy.filter((record) => targetKeys.has(record.key));
  if (collisions.length > 0) {
    throw new Error(`目标世界已有同名插件数据，未写入任何内容：${collisions.map((record) => record.key).join("、")}`);
  }
  await pluginDataRepository.addMany(legacy.map((record) => ({
    ...record,
    id: pluginDataId(worldId, pluginId, record.key),
    worldId,
    dataSchemaVersion: record.dataSchemaVersion ?? 1,
    updatedAt: Date.now(),
  })));
  return legacy.length;
}

/** 查询指定插件的旧全局命名空间数据记录 */
export async function listLegacyPluginData(pluginId: string): Promise<PluginDataRecord[]> {
  return pluginDataRepository.legacyByPlugin(pluginId);
}

/** 只清理用户已确认迁移过的旧全局命名空间。 */
export async function deleteLegacyPluginData(pluginId: string): Promise<void> {
  const legacy = await pluginDataRepository.legacyByPlugin(pluginId);
  await pluginDataRepository.deleteMany(legacy.map((record) => record.id || legacyPluginDataId(pluginId, record.key)));
}
