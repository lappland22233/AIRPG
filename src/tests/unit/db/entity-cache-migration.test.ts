import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDatabase, requestToPromise, resetDbSingletonForTests } from "@/db/indexed-db";
import { ENTITY_CACHE_KEY_PATH, ENTITY_CACHE_STORES, entityCacheKey } from "@/db/entity-cache-key";
import { DB_NAME, DB_VERSION, SCHEMA } from "@/db/schema";
import { charactersRepository } from "@/db/repositories/characters-repository";
import { itemsRepository } from "@/db/repositories/items-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { questsRepository } from "@/db/repositories/quests-repository";

const legacyIndexes = new Set(["id", "worldId_timelineId"]);
const cacheNames = new Set<string>(ENTITY_CACHE_STORES);

async function createV5Database(factory: IDBFactory): Promise<IDBDatabase> {
  const request = factory.open(DB_NAME, 5);
  request.onupgradeneeded = () => {
    const db = request.result;
    for (const definition of SCHEMA) {
      const isCache = cacheNames.has(definition.name);
      const store = db.createObjectStore(definition.name, { keyPath: isCache ? "id" : definition.keyPath });
      for (const index of definition.indexes) {
        if (isCache && legacyIndexes.has(index.name)) continue;
        store.createIndex(index.name, index.keyPath, { unique: index.unique });
      }
    }
    const tx = request.transaction!;
    const worlds = tx.objectStore("worlds");
    worlds.add({ id: "w-one", name: "First world" });
    worlds.add({ id: "w-two", name: "Second world" });
    const timelines = tx.objectStore("timelines");
    timelines.add({ id: "w-one:main", worldId: "w-one" });
    timelines.add({ id: "w-one:branch", worldId: "w-one" });
    timelines.add({ id: "w-two:main", worldId: "w-two" });
    tx.objectStore("events").add({ id: "event1", timelineId: "w-one:main", seq: 1 });
    tx.objectStore("schemaVersions").add({ id: "global", version: 5, migrations: [] });
    for (const name of ENTITY_CACHE_STORES) {
      const store = tx.objectStore(name);
      store.add({ id: "original", worldId: "w-one", timelineId: "w-one:branch", note: name });
      store.add({ id: "missing-world", timelineId: "w-one:main" });
      store.add({ id: "missing-timeline", worldId: "w-two" });
      store.add({ id: "ambiguous-timeline", worldId: "w-one" });
      store.add({ id: "unknown-timeline", worldId: "w-one", timelineId: "w-one:legacy" });
      store.add({ id: "conflicting-world", worldId: "w-one", timelineId: "w-two:main" });
    }
  };
  return requestToPromise(request);
}

describe("IndexedDB v6 实体缓存迁移", () => {
  let active: IDBDatabase | undefined;
  let factory: IDBFactory;

  beforeEach(() => {
    factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
    resetDbSingletonForTests();
  });
  afterEach(() => {
    active?.close();
    active = undefined;
    resetDbSingletonForTests();
    vi.unstubAllGlobals();
  });

  it("原生复合主键保留 v5 数据，只回补可唯一定位的归属", async () => {
    (await createV5Database(factory)).close();
    active = await openDatabase();
    expect(active.version).toBe(DB_VERSION);
    const tx = active.transaction([...ENTITY_CACHE_STORES, "events", "schemaVersions"]);
    for (const name of ENTITY_CACHE_STORES) {
      const store = tx.objectStore(name);
      expect(store.keyPath).toEqual(ENTITY_CACHE_KEY_PATH);
      expect(store.index("worldId_timelineId").keyPath).toEqual(["worldId", "timelineId"]);
      expect(store.index("id").unique).toBe(false);
    }
    const repos = [charactersRepository, locationsRepository, itemsRepository, questsRepository];
    for (const [index, repo] of repos.entries()) {
      expect(await repo.getScoped("w-one", "w-one:branch", "original")).toMatchObject({
        id: "original", worldId: "w-one", timelineId: "w-one:branch", note: ENTITY_CACHE_STORES[index],
      });
      expect(await repo.byTimeline("w-one", "w-one:main")).toEqual([
        expect.objectContaining({ id: "missing-world", worldId: "w-one" }),
      ]);
      expect(await repo.byTimeline("w-two", "w-two:main")).toEqual([
        expect.objectContaining({ id: "missing-timeline", timelineId: "w-two:main" }),
      ]);
      expect(await repo.byTimeline("w-two", "w-one:main")).toEqual([]);
      // Treat scope fields already persisted in v5 as authoritative, even if
      // metadata was never written or is inconsistent in that old database.
      expect(await repo.getScoped("w-one", "w-one:legacy", "unknown-timeline")).toBeDefined();
      expect(await repo.getScoped("w-one", "w-two:main", "conflicting-world")).toBeDefined();
      expect(await repo.getScoped("w-two", "w-two:main", "conflicting-world")).toBeUndefined();
      expect(await repo.get("ambiguous-timeline")).toBeUndefined();
      expect(await repo.count()).toBe(5);
    }
    const metadata = active.transaction(["events", "schemaVersions"]);
    expect(await requestToPromise(metadata.objectStore("events").get("event1"))).toEqual({
      id: "event1", timelineId: "w-one:main", seq: 1,
    });
    expect(await requestToPromise(metadata.objectStore("schemaVersions").get("global"))).toMatchObject({
      version: 6, migrations: ["builtin:5-6-scope-entity-cache-primary-keys"],
    });
  });

  it("复用业务 ID 的角色按世界和分支共存，无作用域操作拒绝歧义", async () => {
    (await createV5Database(factory)).close();
    active = await openDatabase();
    const original = (await charactersRepository.get("original"))!;
    expect(original.timelineId).toBe("w-one:branch");
    await charactersRepository.putMany([
      { ...original, timelineId: "w-one:main" },
      { ...original, worldId: "w-two", timelineId: "w-two:main" },
    ]);
    await expect(charactersRepository.get("original")).rejects.toThrow(/指定查询范围/);
    await expect(charactersRepository.deleteMany(["original", "missing-world"])).rejects.toThrow(/指定删除范围/);
    expect(await charactersRepository.get("missing-world")).toBeDefined();
    await charactersRepository.deleteScoped("w-one", "w-one:main", "original");
    expect(await charactersRepository.getScoped("w-one", "w-one:main", "original")).toBeUndefined();
    expect(await charactersRepository.getScoped("w-one", "w-one:branch", "original")).toEqual(original);
    expect(await charactersRepository.getScoped("w-two", "w-two:main", "original")).toMatchObject({
      id: "original", worldId: "w-two",
    });
  });

  it("迁移复制中途抛错时回滚仓库结构、数据及版本，随后可重试", async () => {
    (await createV5Database(factory)).close();
    const originalAdd = IDBObjectStore.prototype.add;
    const failure = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === "items" && Array.isArray(this.keyPath)) throw new Error("模拟 v6 复制失败");
      return originalAdd.call(this, value, key);
    });
    try {
      await expect(openDatabase()).rejects.toMatchObject({ kind: "transaction" });
    } finally {
      failure.mockRestore();
    }

    const old = await requestToPromise(factory.open(DB_NAME, 5));
    try {
      expect(old.version).toBe(5);
      const tx = old.transaction([...ENTITY_CACHE_STORES, "events", "schemaVersions"]);
      const work = ENTITY_CACHE_STORES.map(async (name) => {
        const store = tx.objectStore(name);
        expect(store.keyPath).toBe("id");
        expect(store.indexNames.contains("worldId_timelineId")).toBe(false);
        expect(await requestToPromise(store.get("original"))).toMatchObject({ note: name });
      });
      const [event, schemaVersion] = await Promise.all([
        requestToPromise(tx.objectStore("events").get("event1")),
        requestToPromise(tx.objectStore("schemaVersions").get("global")),
        ...work,
      ]);
      expect(event).toMatchObject({ seq: 1 });
      expect(schemaVersion).toMatchObject({ version: 5 });
    } finally {
      old.close();
    }

    active = await openDatabase();
    const store = active.transaction("items").objectStore("items");
    expect(await requestToPromise(store.get(entityCacheKey("w-one", "w-one:branch", "original"))))
      .toMatchObject({ id: "original", note: "items" });
  });
});
