/**
 * IndexedDB Schema：19 个对象仓库与索引定义。
 * 升级只允许向前（migration-manager 登记迁移）。
 */

import { applyDatabaseMigrations, ensureStoreIndexes } from "./migrations";
import { ENTITY_CACHE_KEY_PATH } from "./entity-cache-key";

export const DB_NAME = "worldloom";
export const DB_VERSION = 6;

export const STORE_NAMES = [
  "worlds",
  "timelines",
  "gameStates",
  "saveSlots",
  "characters",
  "locations",
  "items",
  "quests",

  "events",
  "memories",
  "summaries",
  "snapshots",
  "aiConfigs",
  "requestLogs",
  "narrativeHistory",
  "aiProposals",
  "schemaVersions",
  "plugins",
  "pluginData",
] as const;

export type StoreName = (typeof STORE_NAMES)[number];

export interface IndexSchema {
  name: string;
  keyPath: string | string[];
  unique?: boolean;
}

export interface StoreSchema {
  name: StoreName;
  keyPath: string | string[];
  indexes: IndexSchema[];
}

export const SCHEMA: StoreSchema[] = [
  {
    name: "worlds",
    keyPath: "id",
    indexes: [{ name: "updatedAt", keyPath: "updatedAt" }, { name: "style", keyPath: "style" }],
  },
  {
    name: "timelines",
    keyPath: "id",
    indexes: [{ name: "worldId", keyPath: "worldId" }],
  },
  {
    name: "gameStates",
    keyPath: "id",
    indexes: [{ name: "worldId", keyPath: "worldId" }, { name: "timelineId", keyPath: "timelineId" }],
  },
  {
    name: "saveSlots",
    keyPath: "id",
    indexes: [
      { name: "worldId", keyPath: "worldId" },
      { name: "slotType", keyPath: "slotType" },
      { name: "lastPlayedAt", keyPath: "lastPlayedAt" },
    ],
  },
  {
    name: "characters",
    keyPath: ENTITY_CACHE_KEY_PATH,
    indexes: [
      { name: "worldId", keyPath: "worldId" },
      { name: "timelineId", keyPath: "timelineId" },
      { name: "worldId_timelineId", keyPath: ["worldId", "timelineId"] },
      { name: "id", keyPath: "id" },
      { name: "locationId", keyPath: "locationId" },
      { name: "alive", keyPath: "alive" },
    ],
  },
  {
    name: "locations",
    keyPath: ENTITY_CACHE_KEY_PATH,
    indexes: [
      { name: "worldId", keyPath: "worldId" },
      { name: "timelineId", keyPath: "timelineId" },
      { name: "worldId_timelineId", keyPath: ["worldId", "timelineId"] },
      { name: "id", keyPath: "id" },
      { name: "locationId", keyPath: "locationId" },
    ],
  },
  {
    name: "items",
    keyPath: ENTITY_CACHE_KEY_PATH,
    indexes: [
      { name: "worldId", keyPath: "worldId" },
      { name: "timelineId", keyPath: "timelineId" },
      { name: "worldId_timelineId", keyPath: ["worldId", "timelineId"] },
      { name: "id", keyPath: "id" },
      { name: "ownerId", keyPath: "ownerId" },
      { name: "itemId", keyPath: "itemId" },
    ],
  },
  {
    name: "quests",
    keyPath: ENTITY_CACHE_KEY_PATH,
    indexes: [
      { name: "worldId", keyPath: "worldId" },
      { name: "timelineId", keyPath: "timelineId" },
      { name: "worldId_timelineId", keyPath: ["worldId", "timelineId"] },
      { name: "id", keyPath: "id" },
      { name: "status", keyPath: "status" },
    ],
  },
  {
    name: "events",
    keyPath: "id",
    indexes: [
      { name: "timelineId_seq", keyPath: ["timelineId", "seq"], unique: true },
      { name: "timelineId_type", keyPath: ["timelineId", "type"] },
      { name: "worldId", keyPath: "worldId" },
      { name: "actorId", keyPath: "actorId" },
      { name: "sourceActionId", keyPath: "sourceActionId" },
    ],
  },
  {
    name: "memories",
    keyPath: "id",
    indexes: [
      { name: "timelineId_status", keyPath: ["timelineId", "status"] },
      { name: "timelineId_category", keyPath: ["timelineId", "category"] },
      { name: "importanceLevel", keyPath: "importanceLevel" },
    ],
  },
  {
    name: "summaries",
    keyPath: "id",
    indexes: [{ name: "timelineId_fromSeq", keyPath: ["timelineId", "fromSeq"] }],
  },
  {
    name: "snapshots",
    keyPath: "id",
    indexes: [{ name: "timelineId_seq", keyPath: ["timelineId", "seq"] }],
  },
  {
    name: "aiConfigs",
    keyPath: "id",
    indexes: [{ name: "worldId", keyPath: "worldId" }],
  },
  {
    name: "requestLogs",
    keyPath: "id",
    indexes: [
      { name: "worldId_createdAt", keyPath: ["worldId", "createdAt"] },
      { name: "timelineId", keyPath: "timelineId" },
    ],
  },
  {
    name: "narrativeHistory",
    keyPath: "id",
    indexes: [{ name: "timelineId_seq", keyPath: ["timelineId", "seq"] }],
  },
  {
    name: "aiProposals",
    keyPath: "id",
    indexes: [
      { name: "worldId", keyPath: "worldId" },
      { name: "timelineId", keyPath: "timelineId" },
      { name: "turnId", keyPath: "turnId" },
      { name: "status", keyPath: "status" },
      { name: "timelineId_status", keyPath: ["timelineId", "status"] },
    ],
  },
  {
    name: "schemaVersions",
    keyPath: "id",
    indexes: [],
  },
  {
    name: "plugins",
    keyPath: "id",
    indexes: [{ name: "status", keyPath: "status" }],
  },
  {
    name: "pluginData",
    keyPath: "id",
    indexes: [
      { name: "pluginId", keyPath: "pluginId" },
      { name: "worldId", keyPath: "worldId" },
      { name: "worldId_pluginId", keyPath: ["worldId", "pluginId"] },
    ],
  },
];

/** 建库/升级：创建缺失仓库与索引（只向前）。必须在 versionchange 事务内调用。 */
export function upgradeDatabase(tx: IDBTransaction, oldVersion: number): void {
  const db = tx.db;
  for (const store of SCHEMA) {
    let objectStore: IDBObjectStore;
    if (!db.objectStoreNames.contains(store.name)) {
      objectStore = db.createObjectStore(store.name, { keyPath: store.keyPath });
    } else {
      objectStore = tx.objectStore(store.name);
    }
    // The v6 migration recreates old entity caches and their indexes together.
    if (!Array.isArray(store.keyPath) || Array.isArray(objectStore.keyPath)) {
      ensureStoreIndexes(objectStore, store.indexes);
    }
  }
  applyDatabaseMigrations(tx, oldVersion, DB_VERSION, SCHEMA);
}
