/**
 * 数据库迁移登记（阶段 6 完善）。
 * 每条迁移：从 fromVersion 到 toVersion 的纯数据变换函数。
 */

import type { StoreName } from "./schema";

export interface Migration {
  fromVersion: number;
  toVersion: number;
  name: string;
  /** 在 versionchange 事务内对指定仓库执行数据变换 */
  run(tx: IDBTransaction, stores: Record<StoreName, IDBObjectStore | undefined>): void;
}

export const MIGRATIONS: Migration[] = [
  {
    fromVersion: 1,
    toVersion: 2,
    name: "builtin:1-2-world-identity-indexes",
    run() { /* indexes are created by upgradeDatabase */ },
  },
  {
    fromVersion: 2,
    toVersion: 3,
    name: "builtin:2-3-ai-proposals",
    // 新增 aiProposals 仓库（AI 提议事件待确认项）。仓库由 upgradeDatabase 自动创建，
    // 此处无数据变换 —— 登记在此仅为保留迁移轨迹。
    run() {
      /* 无数据迁移 */
    },
  },
  {
    fromVersion: 3,
    toVersion: 4,
    name: "builtin:3-4-world-scoped-plugin-data",
    run() {},
  },
  {
    fromVersion: 4,
    toVersion: 5,
    name: "builtin:4-5-remove-empty-relationships-store",
    run(tx) {
      if (tx.db.objectStoreNames.contains("relationships")) {
        tx.db.deleteObjectStore("relationships");
      }
    },

  },
];

/** 已应用的 schema 版本记录（schemaVersions 仓库） */
export interface SchemaVersionRecord {
  id: string; // "global"
  version: number;
  appliedAt: number;
  migrations: string[];
}

/** 在 IndexedDB versionchange 事务中应用升级轨迹。 */
export function applyDatabaseMigrations(
  tx: IDBTransaction,
  oldVersion: number,
  targetVersion: number,
  storeNames: readonly StoreName[],
): void {
  if (oldVersion === 0) {
    const store = tx.objectStore("schemaVersions");
    store.put({ id: "global", version: targetVersion, appliedAt: Date.now(), migrations: [] });
    return;
  }
  let version = oldVersion;
  const applied: string[] = [];
  while (version < targetVersion) {
    const migration = MIGRATIONS.find((candidate) => candidate.fromVersion === version);
    if (!migration || migration.toVersion !== version + 1) {
      throw new Error(`缺少数据库迁移：${version} → ${version + 1}`);
    }
    const stores = Object.fromEntries(storeNames.map((name) => [
      name,
      tx.db.objectStoreNames.contains(name) ? tx.objectStore(name) : undefined,
    ])) as Record<StoreName, IDBObjectStore | undefined>;
    migration.run(tx, stores);
    applied.push(migration.name);
    version = migration.toVersion;
  }
  tx.objectStore("schemaVersions").put({
    id: "global",
    version: targetVersion,
    appliedAt: Date.now(),
    migrations: applied,
  });
}
