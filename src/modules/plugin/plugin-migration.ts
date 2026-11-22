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

interface MigrationGroup {
  worldId: WorldId | undefined;
  before: PluginDataRecord[];
  after: PluginDataRecord[];
}

function groupPluginData(records: PluginDataRecord[]): Map<WorldId | undefined, PluginDataRecord[]> {
  const groups = new Map<WorldId | undefined, PluginDataRecord[]>();
  for (const record of records) {
    const worldId = record.worldId || undefined;
    const group = groups.get(worldId) ?? [];
    group.push(record);
    groups.set(worldId, group);
  }
  return groups;
}

async function prepareMigrationGroup(
  pluginId: string,
  worldId: WorldId | undefined,
  records: PluginDataRecord[],
  toVersion: number,
  steps: PluginDataMigrationStep[],
  fallbackMigrate?: PluginDataMigrationHandler,
): Promise<MigrationGroup | undefined> {
  let currentVersion = Math.min(...records.map((record) => record.dataSchemaVersion ?? 1));
  if (currentVersion >= toVersion) return;
  let values: Record<string, unknown> = Object.create(null);
  for (const record of records) values[record.key] = deepClone(record.value);

  while (currentVersion < toVersion) {
    const step = steps.find((item) => item.fromVersion === currentVersion &&
      item.toVersion > currentVersion && item.toVersion <= toVersion);
    if (step) {
      values = await step.migrate(values, { worldId, fromVersion: currentVersion, toVersion: step.toVersion });
      currentVersion = step.toVersion;
    } else if (fallbackMigrate) {
      values = await fallbackMigrate(values, { worldId, fromVersion: currentVersion, toVersion });
      currentVersion = toVersion;
    } else {
      throw new Error(`插件 ${pluginId} 数据升级缺少迁移器：未找到从 v${currentVersion} 到 v${toVersion} 的迁移规则`);
    }
  }

  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new Error(`插件 ${pluginId} 迁移器必须返回键值对象`);
  }
  const keys = Object.keys(values);
  if (keys.length > PLUGIN_DATA_LIMITS.maxKeysPerPlugin) {
    throw new Error(`插件 ${pluginId} 数据迁移后键数量 (${keys.length}) 超过上限 ${PLUGIN_DATA_LIMITS.maxKeysPerPlugin}`);
  }
  const now = Date.now();
  const after = keys.map((key) => {
    if (!key || key.length > PLUGIN_DATA_LIMITS.maxKeyLength) {
      throw new Error(`插件 ${pluginId} 数据迁移后含空键或键超长`);
    }
    const value = values[key];
    if (pluginDataSize(value) > PLUGIN_DATA_LIMITS.maxValueBytes) {
      throw new Error(`插件 ${pluginId} 键 ${key} 迁移后值体积超过单条上限`);
    }
    return {
      id: worldId ? pluginDataId(worldId, pluginId, key) : legacyPluginDataId(pluginId, key),
      pluginId,
      key,
      worldId,
      dataSchemaVersion: toVersion,
      value: deepClone(value),
      updatedAt: now,
    };
  });
  return { worldId, before: records, after };
}

/** Produce the migration plan without modifying the store or the previous plugin. */
export async function preparePluginDataMigration(
  pluginId: string,
  existing: PluginDataRecord[],
  fromVersion: number,
  toVersion: number,
  steps: PluginDataMigrationStep[] = [],
  fallbackMigrate?: PluginDataMigrationHandler,
): Promise<MigrationGroup[]> {
  if (fromVersion === toVersion) return [];
  if (toVersion < fromVersion) {
    throw new Error(`插件 ${pluginId} 不支持数据版本降级：从 v${fromVersion} 到 v${toVersion}`);
  }
  const groups: MigrationGroup[] = [];
  for (const [worldId, records] of groupPluginData(existing)) {
    const group = await prepareMigrationGroup(pluginId, worldId, records, toVersion, steps, fallbackMigrate);
    if (group) groups.push(group);
  }
  return groups;
}

/** Standalone migration retains its per-namespace transaction contract. */
export async function executePluginDataMigration(
  pluginId: string,
  fromVersion: number,
  toVersion: number,
  steps: PluginDataMigrationStep[] = [],
  fallbackMigrate?: PluginDataMigrationHandler,
): Promise<{ migratedCount: number; worldsAffected: number }> {
  if (fromVersion === toVersion) return { migratedCount: 0, worldsAffected: 0 };
  if (toVersion < fromVersion) {
    throw new Error(`插件 ${pluginId} 不支持数据版本降级：从 v${fromVersion} 到 v${toVersion}`);
  }
  const allSteps = [...getPluginDataMigrators(pluginId), ...steps];
  const groups = groupPluginData(await pluginDataRepository.byPlugin(pluginId));
  let migratedCount = 0;
  let worldsAffected = 0;
  for (const [worldId, records] of groups) {
    const group = await prepareMigrationGroup(pluginId, worldId, records, toVersion, allSteps, fallbackMigrate);
    if (!group) continue;
    await runInTransaction(["pluginData"], "readwrite", (tx) => {
      const store = tx.objectStore("pluginData");
      for (const record of group.before) store.delete(record.id);
      for (const record of group.after) store.add(record);
    });
    migratedCount += group.after.length;
    worldsAffected++;
  }
  return { migratedCount, worldsAffected };
}
