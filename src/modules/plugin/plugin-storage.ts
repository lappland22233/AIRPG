/**
 * 插件存储按世界隔离。未传世界 ID 的旧 API 仅使用当前打开的世界，
 * 新插件可通过 forWorld 显式选取命名空间。
 */

import type { PluginStorage } from "@/types";
import type { WorldId } from "@/types/common";
import type { PluginDataRecord, PluginInstance, PluginManifest } from "@/types/plugin";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import { deepClone } from "@/db/clone";
import { PLUGIN_DATA_LIMITS, assertPluginWorldLimit, pluginDataSize } from "./storage-limits";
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

function buildRecord(pluginId: string, worldId: WorldId, key: string, value: unknown, dataSchemaVersion: number): PluginDataRecord {
  if (!key || key.length > PLUGIN_DATA_LIMITS.maxKeyLength) throw new Error("插件数据键为空或过长");
  if (pluginDataSize(value) > PLUGIN_DATA_LIMITS.maxValueBytes) throw new Error("插件数据值超过大小限制");
  return { id: pluginDataId(worldId, pluginId, key), pluginId, key, worldId, dataSchemaVersion,
    value: deepClone(value), updatedAt: Date.now() };
}

function scopedStorage(pluginId: string, worldId: WorldId, getDataSchemaVersion?: () => number, owner?: StorageVersion, canWrite?: () => boolean): PluginStorage {
  const id = (key: string) => pluginDataId(worldId, pluginId, key);
  return {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      const record = await pluginDataRepository.get(id(key));
      return record?.value as T | undefined;
    },
    async set<T = unknown>(key: string, value: T): Promise<void> {
      if (canWrite && !canWrite()) throw new Error("插件升级期间已暂停旧版本数据写入。");
      const record = buildRecord(pluginId, worldId, key, value, getDataSchemaVersion?.() ?? 1);
      await runInTransaction(owner ? ["plugins", "pluginData"] : ["pluginData"], "readwrite", async (tx) => {
        await assertStorageVersion(tx, pluginId, owner);
        const store = tx.objectStore("pluginData");
        const records = await requestToPromise(store.index("worldId").getAll(worldId) as IDBRequest<PluginDataRecord[]>);
        assertPluginWorldLimit([...records.filter((old) => old.id !== record.id), record], pluginId);
        if (canWrite && !canWrite()) throw new Error("插件升级期间已暂停旧版本数据写入。");
        store.put(record);
      });
    },
    async delete(key: string): Promise<void> {
      if (canWrite && !canWrite()) throw new Error("插件升级期间已暂停旧版本数据写入。");
      if (!owner) return pluginDataRepository.delete(id(key));
      await runInTransaction(["plugins", "pluginData"], "readwrite", async (tx) => {
        await assertStorageVersion(tx, pluginId, owner);
        if (canWrite && !canWrite()) throw new Error("插件升级期间已暂停旧版本数据写入。");
        tx.objectStore("pluginData").delete(id(key));
      });
    },
    async keys(): Promise<string[]> {
      return (await pluginDataRepository.byWorldAndPlugin(worldId, pluginId)).map((record) => record.key);
    },
    forWorld: (nextWorldId) => scopedStorage(pluginId, nextWorldId, getDataSchemaVersion, owner, canWrite),
  };
}

export function createPluginStorage(pluginId: string, getDataSchemaVersion?: () => number, owner?: StorageVersion, canWrite?: () => boolean): PluginStorage {
  const current = (): PluginStorage | undefined => activeWorldId ? scopedStorage(pluginId, activeWorldId, getDataSchemaVersion, owner, canWrite) : undefined;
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
    forWorld: (worldId) => scopedStorage(pluginId, worldId, getDataSchemaVersion, owner, canWrite),
  };
}

/** 把旧全局命名空间复制到用户选定的世界；冲突时整批失败且旧值保留。 */
export async function copyLegacyPluginDataToWorld(pluginId: string, worldId: WorldId): Promise<number> {
  return runInTransaction(["pluginData"], "readwrite", async (tx) => {
    const data = tx.objectStore("pluginData");
    const records = await requestToPromise(data.index("pluginId").getAll(pluginId) as IDBRequest<PluginDataRecord[]>);
    const legacy = records.filter((record) => !record.worldId);
    const targetKeys = new Set(records.filter((record) => record.worldId === worldId).map((record) => record.key));
    const collisions = legacy.filter((record) => targetKeys.has(record.key));
    if (collisions.length > 0) {
      throw new Error(`目标世界已有同名插件数据，未写入任何内容：${collisions.map((record) => record.key).join("、")}`);
    }
    for (const record of legacy) {
      data.add({ ...record, id: pluginDataId(worldId, pluginId, record.key), worldId,
        dataSchemaVersion: record.dataSchemaVersion ?? 1, updatedAt: Date.now() });
    }
    return legacy.length;
  });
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

type StorageVersion = Pick<PluginManifest, "version" | "entry" | "dataSchemaVersion">;

async function assertStorageVersion(tx: IDBTransaction, pluginId: string, expected?: StorageVersion): Promise<void> {
  if (!expected) return;
  const installed = await requestToPromise(tx.objectStore("plugins").get(pluginId) as IDBRequest<PluginInstance | undefined>);
  if (!installed || installed.manifest.version !== expected.version || installed.manifest.entry !== expected.entry ||
      (installed.manifest.dataSchemaVersion ?? 1) !== (expected.dataSchemaVersion ?? 1)) {
    throw new Error("插件版本已更新或移除，旧插件不能再写入数据。");
  }
}

/** Buffer writes made by upgrade setup until the candidate has initialized. */
export function stagePluginSetupStorage(
  pluginId: string, manifest: PluginManifest, baseline: PluginDataRecord[], canWrite: () => boolean,
) {
  const current = new Map(baseline.map((record) => [record.id, record]));
  const live = createPluginStorage(pluginId, () => manifest.dataSchemaVersion ?? 1, manifest, canWrite);
  let mode: "staged" | "committing" | "live" | "discarded" = "staged";
  const dirtyWorlds = new Set<WorldId>();

  function storage(worldId?: WorldId): PluginStorage {
    const scope = () => worldId ?? activeWorldId;
    const liveScope = () => worldId ? live.forWorld(worldId) : live;
    const assertOpen = () => {
      if (mode === "discarded") throw new Error("插件升级初始化已取消");
    };
    return {
      async get<T>(key: string): Promise<T | undefined> {
        assertOpen();
        if (mode === "live") return liveScope().get<T>(key);
        const id = scope();
        return id ? deepClone(current.get(pluginDataId(id, pluginId, key))?.value) as T | undefined : undefined;
      },
      async set<T>(key: string, value: T): Promise<void> {
        assertOpen();
        if (mode === "live") return liveScope().set(key, value);
        if (mode === "committing") throw new Error("插件初始化数据正在提交，请稍后重试。");
        const id = scope();
        if (!id) throw new Error("插件存储需要活动世界，请使用 storage.forWorld(worldId)");
        const record = buildRecord(pluginId, id, key, value, manifest.dataSchemaVersion ?? 1);
        current.set(record.id, record);
        dirtyWorlds.add(id);
      },
      async delete(key: string): Promise<void> {
        assertOpen();
        if (mode === "live") return liveScope().delete(key);
        if (mode === "committing") throw new Error("插件初始化数据正在提交，请稍后重试。");
        const id = scope();
        if (id && current.delete(pluginDataId(id, pluginId, key))) dirtyWorlds.add(id);
      },
      async keys(): Promise<string[]> {
        assertOpen();
        if (mode === "live") return liveScope().keys();
        const id = scope();
        return id ? [...current.values()].filter((record) => record.worldId === id).map((record) => record.key) : [];
      },
      forWorld: (id) => storage(id),
    };
  }

  return {
    storage: storage(),
    changes: () => {
      mode = "committing";
      return [...dirtyWorlds].map((worldId) => ({
        worldId,
        after: [...current.values()].filter((record) => record.worldId === worldId),
      }));
    },
    activate: () => { mode = "live"; current.clear(); },
    discard: () => { mode = "discarded"; current.clear(); },
  };
}
