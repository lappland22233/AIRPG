/**
 * 插件数据版本迁移与存档导出脱敏清洗。
 */

import type { WorldId, Disposable } from "@/types/common";
import type {
  PluginDataRecord,
  PluginDataMigrationHandler,
  PluginDataMigrationStep,
  PluginSaveRedactor,
} from "@/types/plugin";
import {
  pluginDataRepository,
  pluginDataId,
  legacyPluginDataId,
} from "@/db/repositories/plugin-data-repository";
import { deepClone } from "@/db/clone";
import { runInTransaction } from "@/db/indexed-db";
import { PLUGIN_DATA_LIMITS, pluginDataSize } from "./storage-limits";

/** 敏感键匹配规则（用于 redacted 导出时的默认保底脱敏） */
export const SENSITIVE_KEY_PATTERN =
  /^(token|auth|secret|password|credential|apiKey|api_key|bearer|private_key|privateKey|cookie|authorization)$/i;

export const SENSITIVE_KEY_SUBSTRING_PATTERN =
  /(token|secret|password|credential|private_key|apikey|auth|bearer|authorization)/i;

/** 模块级脱敏与迁移注册表（跨实例共享） */
const saveRedactors = new Map<string, PluginSaveRedactor>();
const dataMigrators = new Map<string, PluginDataMigrationStep[]>();

export function registerPluginSaveRedactor(pluginId: string, redactor: PluginSaveRedactor): Disposable {
  saveRedactors.set(pluginId, redactor);
  return {
    dispose: () => {
      if (saveRedactors.get(pluginId) === redactor) {
        saveRedactors.delete(pluginId);
      }
    },
  };
}

export function getPluginSaveRedactor(pluginId: string): PluginSaveRedactor | undefined {
  return saveRedactors.get(pluginId);
}

export function registerPluginDataMigrator(pluginId: string, step: PluginDataMigrationStep): Disposable {
  const list = dataMigrators.get(pluginId) ?? [];
  list.push(step);
  dataMigrators.set(pluginId, list);
  return {
    dispose: () => {
      const current = dataMigrators.get(pluginId) ?? [];
      dataMigrators.set(pluginId, current.filter((s) => s !== step));
    },
  };
}

export function getPluginDataMigrators(pluginId: string): PluginDataMigrationStep[] {
  return [...(dataMigrators.get(pluginId) ?? [])];
}

/**
 * 默认保底脱敏清洗器：递归检测敏感字段并打码为 [REDACTED]，保留普通游戏状态
 */
export function sanitizePluginDataForExport(values: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, val] of Object.entries(values)) {
    if (SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_KEY_SUBSTRING_PATTERN.test(key)) {
      result[key] = "[REDACTED]";
      continue;
    }
    if (Array.isArray(val)) {
      result[key] = val.map((item) =>
        item && typeof item === "object" && !Array.isArray(item)
          ? sanitizePluginDataForExport(item as Record<string, unknown>)
          : Array.isArray(item)
            ? item.map((sub) => sub && typeof sub === "object" ? sanitizePluginDataForExport(sub as Record<string, unknown>) : deepClone(sub))
            : deepClone(item),
      );
    } else if (val && typeof val === "object") {
      result[key] = sanitizePluginDataForExport(val as Record<string, unknown>);
    } else {
      result[key] = deepClone(val);
    }
  }
  return result;
}

/**
 * 执行指定插件的数据版本迁移
 */
export async function executePluginDataMigration(
  pluginId: string,
  fromVersion: number,
  toVersion: number,
  steps: PluginDataMigrationStep[] = [],
  fallbackMigrate?: PluginDataMigrationHandler,
): Promise<{ migratedCount: number; worldsAffected: number }> {
  if (fromVersion === toVersion) {
    return { migratedCount: 0, worldsAffected: 0 };
  }
  if (toVersion < fromVersion) {
    throw new Error(`插件 ${pluginId} 不支持数据版本降级：从 v${fromVersion} 到 v${toVersion}`);
  }

  const existingRecords = await pluginDataRepository.byPlugin(pluginId);
  if (existingRecords.length === 0) {
    return { migratedCount: 0, worldsAffected: 0 };
  }

  // 按 worldId 分组（undefined 表示旧全局数据）
  const groups = new Map<string, PluginDataRecord[]>();
  for (const record of existingRecords) {
    const groupKey = record.worldId ?? "__legacy_global__";
    const list = groups.get(groupKey) ?? [];
    list.push(record);
    groups.set(groupKey, list);
  }

  let totalMigrated = 0;
  let worldsCount = 0;

  // 合并全局已注册的步骤
  const allSteps = [...getPluginDataMigrators(pluginId), ...steps];

  for (const [groupKey, records] of groups.entries()) {
    const worldId: WorldId | undefined = groupKey === "__legacy_global__" ? undefined : groupKey;
    const currentGroupVersion = Math.min(...records.map((r) => r.dataSchemaVersion ?? 1));
    if (currentGroupVersion >= toVersion) {
      continue;
    }

    let values: Record<string, unknown> = Object.create(null);
    for (const r of records) {
      values[r.key] = deepClone(r.value);
    }

    // 逐级执行迁移步骤
    let curr = currentGroupVersion;
    while (curr < toVersion) {
      // 优先寻找以 curr 为起点的单步或直接跨步
      const step = allSteps.find((s) => s.fromVersion === curr && s.toVersion <= toVersion);
      if (step) {
        values = await step.migrate(values, { worldId, fromVersion: curr, toVersion: step.toVersion });
        curr = step.toVersion;
      } else if (fallbackMigrate) {
        values = await fallbackMigrate(values, { worldId, fromVersion: curr, toVersion });
        curr = toVersion;
      } else {
        throw new Error(
          `插件 ${pluginId} 数据升级缺少迁移器：未找到从 v${curr} 到 v${toVersion} 的迁移规则`,
        );
      }
    }

    // 校验新数据大小与数量限制
    const newKeys = Object.keys(values);
    if (newKeys.length > PLUGIN_DATA_LIMITS.maxKeysPerPlugin) {
      throw new Error(`插件 ${pluginId} 数据迁移后键数量 (${newKeys.length}) 超过上限 ${PLUGIN_DATA_LIMITS.maxKeysPerPlugin}`);
    }

    // 先完成全部校验与记录构造（可能抛错），再进入事务——
    // 避免「旧记录已删、新记录校验失败」造成插件数据整组丢失。
    const now = Date.now();
    const newRecords: PluginDataRecord[] = newKeys.map((key) => {
      const val = values[key];
      if (pluginDataSize(val) > PLUGIN_DATA_LIMITS.maxValueBytes) {
        throw new Error(`插件 ${pluginId} 键 ${key} 迁移后值体积超过单条上限`);
      }
      return {
        id: worldId ? pluginDataId(worldId, pluginId, key) : legacyPluginDataId(pluginId, key),
        pluginId,
        key,
        worldId,
        dataSchemaVersion: toVersion,
        value: val,
        updatedAt: now,
      };
    });

    // 删除旧记录 + 写入新记录合并进单个事务：任一请求失败则整体回滚（原子迁移）。
    // 事务内只能同步发起请求，不能 await（否则事务提前提交）。
    await runInTransaction(["pluginData"], "readwrite", (tx) => {
      const store = tx.objectStore("pluginData");
      for (const record of records) store.delete(record.id);
      for (const record of newRecords) store.add(deepClone(record));
    });

    totalMigrated += newRecords.length;
    worldsCount += 1;
  }

  return { migratedCount: totalMigrated, worldsAffected: worldsCount };
}

