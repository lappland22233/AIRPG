/**
 * 插件运行态仓库（阶段 7 使用，阶段 1 仅建库）。
 */

import type { PluginDataRecord, PluginInstance } from "@/types/plugin";
import { BaseRepository } from "./base-repository";
import { requestToPromise, runInTransaction } from "../indexed-db";
import { deepClone } from "../clone";
import { stableStringify } from "@/utils/stable-stringify";
import { assertPluginWorldLimit } from "@/modules/plugin/storage-limits";

export class PluginInstancesRepository extends BaseRepository<PluginInstance> {
  constructor() {
    super("plugins");
  }

  async listByStatus(status: PluginInstance["status"]): Promise<PluginInstance[]> {
    return this.byIndex("status", status);
  }

  async commitUpgrade(
    previous: PluginInstance,
    next: PluginInstance,
    baselineData: PluginDataRecord[],
    replacements: readonly { before: PluginDataRecord[]; after: PluginDataRecord[] }[],
  ): Promise<void> {
    const baselineInstance = stableStringify(previous);
    const baselineById = new Map(baselineData.map((record) => [record.id, stableStringify(record)]));
    await runInTransaction(["plugins", "pluginData"], "readwrite", async (tx) => {
      const instances = tx.objectStore("plugins");
      const data = tx.objectStore("pluginData");
      const [latest, latestData] = await Promise.all([
        requestToPromise(instances.get(previous.id) as IDBRequest<PluginInstance | undefined>),
        requestToPromise(data.index("pluginId").getAll(previous.id) as IDBRequest<PluginDataRecord[]>),
      ]);
      if (!latest || stableStringify(latest) !== baselineInstance || latestData.length !== baselineById.size ||
        latestData.some((record) => stableStringify(record) !== baselineById.get(record.id))) {
        throw new Error("插件或其存储在准备升级时已被修改，未覆盖其它写入，请刷新后重试。");
      }
      const affectedWorlds = new Set(replacements.flatMap((group) => group.after.map((record) => record.worldId)).filter(Boolean));
      const deletedIds = new Set(replacements.flatMap((group) => group.before.map((record) => record.id)));
      for (const worldId of affectedWorlds) {
        const records = await requestToPromise(data.index("worldId").getAll(worldId) as IDBRequest<PluginDataRecord[]>);
        const added = replacements.flatMap((group) => group.after.filter((record) => record.worldId === worldId));
        assertPluginWorldLimit([...records.filter((record) => !deletedIds.has(record.id)), ...added], next.id);
      }
      for (const group of replacements) {
        for (const record of group.before) data.delete(record.id);
        for (const record of group.after) data.add(record);
      }
      instances.put(deepClone(next));
    });
  }

  /** Status and permission changes must not resurrect a version superseded in another tab. */
  async updateIfCurrent(previous: PluginInstance, next: PluginInstance): Promise<void> {
    await runInTransaction(["plugins"], "readwrite", async (tx) => {
      const store = tx.objectStore("plugins");
      await assertCurrentInstance(store, previous);
      store.put(deepClone(next));
    });
  }

  async deleteIfCurrent(previous: PluginInstance): Promise<void> {
    await runInTransaction(["plugins", "pluginData"], "readwrite", async (tx) => {
      const store = tx.objectStore("plugins");
      await assertCurrentInstance(store, previous);
      const data = tx.objectStore("pluginData");
      const keys = await requestToPromise(data.index("pluginId").getAllKeys(previous.id));
      for (const key of keys) data.delete(key);
      store.delete(previous.id);
    });
  }
}

async function assertCurrentInstance(store: IDBObjectStore, previous: PluginInstance): Promise<void> {
  const latest = await requestToPromise(store.get(previous.id) as IDBRequest<PluginInstance | undefined>);
  // Diagnostics can change in memory before the next authorized status write.
  const { errorInfo: _local, ...expected } = previous;
  const { errorInfo: _stored, ...persisted } = latest ?? {};
  if (!latest || stableStringify(expected) !== stableStringify(persisted)) {
    throw new Error("插件已由其他会话修改，请刷新后重试。");
  }
}

export const pluginInstancesRepository = new PluginInstancesRepository();
