/**
 * 数据库迁移登记（阶段 6 完善）。
 * 每条迁移：从 fromVersion 到 toVersion 的纯数据变换函数。
 */

import { ENTITY_CACHE_KEY_PATH, ENTITY_CACHE_STORES } from "./entity-cache-key";
import type { IndexSchema, StoreName, StoreSchema } from "./schema";

export interface Migration {
  fromVersion: number;
  toVersion: number;
  name: string;
  /** 在 versionchange 事务内对指定仓库执行数据变换 */
  run(
    tx: IDBTransaction,
    stores: Record<StoreName, IDBObjectStore | undefined>,
    schema: readonly StoreSchema[],
  ): void;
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
  {
    fromVersion: 5,
    toVersion: 6,
    name: "builtin:5-6-scope-entity-cache-primary-keys",
    run: migrateScopedEntityCaches,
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
  schema: readonly StoreSchema[],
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
    const stores = Object.fromEntries(schema.map(({ name }) => [
      name,
      tx.db.objectStoreNames.contains(name) ? tx.objectStore(name) : undefined,
    ])) as Record<StoreName, IDBObjectStore | undefined>;
    migration.run(tx, stores, schema);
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

export function ensureStoreIndexes(store: IDBObjectStore, indexes: readonly IndexSchema[]): void {
  for (const { name, keyPath, unique } of indexes) {
    if (!store.indexNames.contains(name)) store.createIndex(name, keyPath, { unique: unique ?? false });
  }
}

function isEntityCacheKeyPath(path: string | string[] | null): boolean {
  return Array.isArray(path) && path.length === ENTITY_CACHE_KEY_PATH.length
    && path.every((field, index) => field === ENTITY_CACHE_KEY_PATH[index]);
}

/** Preserve explicit scope. Repair missing scope only when the metadata is unambiguous. */
function migrateScopedEntityCaches(
  tx: IDBTransaction,
  stores: Record<StoreName, IDBObjectStore | undefined>,
  schema: readonly StoreSchema[],
): void {
  const caches = ENTITY_CACHE_STORES.flatMap((name) => {
    const old = stores[name];
    if (!old || isEntityCacheKeyPath(old.keyPath)) return [];
    const definition = schema.find((entry) => entry.name === name)!;
    return [{ definition, rows: old.getAll() as IDBRequest<Record<string, unknown>[]> }];
  });
  if (caches.length === 0) return;

  const worldKeys = stores.worlds!.getAllKeys();
  const timelines = stores.timelines!.getAll() as IDBRequest<Array<{ id: string; worldId: string }>>;
  const requests = [worldKeys, timelines, ...caches.map(({ rows }) => rows)];
  let pending = requests.length;
  for (const req of requests) {
    req.onsuccess = () => {
      pending -= 1;
      if (pending !== 0) return;
      try {
        const worlds = new Set(worldKeys.result);
        const worldByTimeline = new Map<string, string>();
        const timelinesByWorld = new Map<string, string[]>();
        for (const timeline of timelines.result) {
          if (!timeline.id || !worlds.has(timeline.worldId)) continue;
          worldByTimeline.set(timeline.id, timeline.worldId);
          const known = timelinesByWorld.get(timeline.worldId) ?? [];
          known.push(timeline.id);
          timelinesByWorld.set(timeline.worldId, known);
        }
        for (const { definition, rows } of caches) {
          tx.db.deleteObjectStore(definition.name);
          const updated = tx.db.createObjectStore(definition.name, { keyPath: definition.keyPath });
          ensureStoreIndexes(updated, definition.indexes);
          for (const row of rows.result) {
            if (typeof row.id !== "string" || !row.id) continue;
            let worldId = typeof row.worldId === "string" && row.worldId ? row.worldId : undefined;
            let timelineId = typeof row.timelineId === "string" && row.timelineId ? row.timelineId : undefined;
            if (!worldId && timelineId) worldId = worldByTimeline.get(timelineId);
            if (!timelineId && worldId) {
              const known = timelinesByWorld.get(worldId);
              if (known?.length === 1) timelineId = known[0];
            }
            if (!worldId || !timelineId) continue;
            updated.add({ ...row, id: row.id, worldId, timelineId });
          }
        }
      } catch {
        // The callback runs later than onupgradeneeded, so explicitly abort any
        // synchronous copy/schema failure here. Failed requests abort natively.
        tx.abort();
      }
    };
  }
}
