/**
 * 存档格式版本与迁移链。
 * - SAVE_FORMAT_VERSION 为当前导出格式版本
 * - 迁移步骤按 fromVersion → toVersion 逐级应用（可被插件通过 saveMigrator 扩展，阶段 7）
 * 迁移只做数据变换，不做业务校验（校验见 save-validator）。
 */

export const ENGINE_VERSION = "0.1.0";
export const SAVE_FORMAT_VERSION = 4;

export interface SaveMigrationStep {
  id: string;
  fromVersion: number;
  toVersion: number;
  description: string;
  migrate(save: Record<string, unknown>): Record<string, unknown>;
}

const steps = new Map<string, SaveMigrationStep>();

export function registerSaveMigration(step: SaveMigrationStep): void {
  steps.set(step.id, step);
}

export function unregisterSaveMigration(id: string): void {
  steps.delete(id);
}

export function listSaveMigrations(): SaveMigrationStep[] {
  return [...steps.values()].sort((a, b) => a.fromVersion - b.fromVersion);
}

/** 内置迁移：0 → 1（补齐 formatVersion 与 meta 结构） */
registerSaveMigration({
  id: "builtin:0-1",
  fromVersion: 0,
  toVersion: 1,
  description: "为早期导出补齐 formatVersion 与 meta 字段",
  migrate(save) {
    const meta = (save.meta as Record<string, unknown> | undefined) ?? {};
    return {
      ...save,
      formatVersion: 1,
      meta: {
        engineVersion: (meta.engineVersion as string) ?? ENGINE_VERSION,
        slotName: meta.slotName,
        turnCount: Number(meta.turnCount ?? 0),
      },
    };
  },
});

/** 把 v1 的全局键值对象迁为带版本的插件命名空间。 */
registerSaveMigration({
  id: "builtin:1-2-plugin-data-versions",
  fromVersion: 1,
  toVersion: 2,
  description: "为插件存档数据加入独立 schema 版本",
  migrate(save) {
    const raw = save.pluginData;
    const pluginData: Record<string, { dataSchemaVersion: number; values: Record<string, unknown> }> = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [pluginId, value] of Object.entries(raw as Record<string, unknown>)) {
        const namespace = value && typeof value === "object" && !Array.isArray(value)
          ? value as Record<string, unknown>
          : {};
        // v1 had no reserved wrapper keys: even `dataSchemaVersion` and `values` may
        // be ordinary plugin data, so preserve the complete namespace as its values.
        pluginData[pluginId] = { dataSchemaVersion: 1, values: namespace };
      }
    }
    return { ...save, formatVersion: 2, pluginData };
  },
});

/**
 * v3 introduces authoritative quest deadlines, skill action clocks and pending
 * loot. Older records omit those optional fields; runtime loading supplies their
 * compatible defaults. Do not rewrite old snapshots: their checksums cover the
 * exact state originally saved.
 */
registerSaveMigration({
  id: "builtin:2-3-core-gameplay",
  fromVersion: 2,
  toVersion: 3,
  description: "支持精确任务期限、技能冷却与待领取战利品，保留旧快照原文",
  migrate(save) {
    return { ...save, formatVersion: 3 };
  },
});

/** v4 records whether all timeline data is present; older exports omitted it. */
registerSaveMigration({
  id: "builtin:3-4-complete-timelines",
  fromVersion: 3,
  toVersion: 4,
  description: "支持完整导出所有时间线，旧文件保留其单时间线数据范围",
  migrate(save) {
    return { ...save, formatVersion: 4 };
  },
});

export interface MigrationOutcome {
  ok: boolean;
  save?: Record<string, unknown>;
  applied: string[];
  errors: string[];
}

/** 逐级迁移到当前格式版本；缺失迁移步骤时失败并说明。 */
export function migrateSave(raw: Record<string, unknown>): MigrationOutcome {
  const applied: string[] = [];
  const errors: string[] = [];
  let current = raw;
  let version = Number(current.formatVersion ?? 0);
  if (!Number.isFinite(version)) {
    return { ok: false, applied, errors: [`formatVersion 非法：${String(current.formatVersion)}`] };
  }
  if (version > SAVE_FORMAT_VERSION) {
    return {
      ok: false,
      applied,
      errors: [`存档格式版本 ${version} 高于当前支持的 ${SAVE_FORMAT_VERSION}，请升级引擎`],
    };
  }

  let guard = 0;
  while (version < SAVE_FORMAT_VERSION) {
    const step = listSaveMigrations().find((s) => s.fromVersion === version);
    if (!step) {
      errors.push(`缺少从格式版本 ${version} 到 ${version + 1} 的迁移步骤`);
      return { ok: false, applied, errors };
    }
    current = step.migrate(current);
    applied.push(step.id);
    version = step.toVersion;
    if (++guard > 64) {
      errors.push("迁移链过长，疑似循环");
      return { ok: false, applied, errors };
    }
  }
  return { ok: true, save: current, applied, errors };
}
