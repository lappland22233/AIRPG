import { expect, test } from "@playwright/test";

test("打开 v5 本地数据时原地迁移实体主键并保留存档记录", async ({ page }) => {
  const caches = ["characters", "locations", "items", "quests"];
  const world = { id: "legacy-world", name: "旧版世界", style: "fantasy", updatedAt: 100, locations: [], items: [], quests: [] };
  const timeline = { id: "legacy-timeline", worldId: world.id };
  const event = { id: "legacy-event", worldId: world.id, timelineId: timeline.id, seq: 1 };
  const record = { id: "shared-entity", worldId: world.id, timelineId: timeline.id, value: "old" };
  await page.route("**/seed-v5", route => route.fulfill({ contentType: "text/html", body: "<!doctype html>" }));
  await page.goto("/seed-v5");
  await page.evaluate(({ caches, world, timeline, event, record }) => new Promise<void>((resolve, reject) => {
    const request = indexedDB.open("worldloom", 5);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore("worlds", { keyPath: "id" }).add(world);
      db.createObjectStore("timelines", { keyPath: "id" }).add(timeline);
      db.createObjectStore("events", { keyPath: "id" }).add(event);
      for (const name of caches) db.createObjectStore(name, { keyPath: "id" }).add(record);
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  }), { caches, world, timeline, event, record });

  await page.goto("/");
  await expect(page.getByText(world.name, { exact: true })).toBeVisible();
  const migrated = await page.evaluate(async ({ caches, record, event }) => {
    function resultOf<T>(request: IDBRequest<T>): Promise<T> {
      return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }

    const db = await resultOf(indexedDB.open("worldloom"));
    try {
      const tx = db.transaction([...caches, "events", "schemaVersions"], "readwrite");
      const complete = new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      const originalEvent = resultOf(tx.objectStore("events").get(event.id));
      const schema = resultOf(tx.objectStore("schemaVersions").get("global"));
      const entities = caches.map(async name => {
        const store = tx.objectStore(name);
        const fork = { ...record, timelineId: "fork", value: "new" };
        store.add(fork);
        const [original, copied] = await Promise.all([
          resultOf(store.get([record.worldId, record.timelineId, record.id])),
          resultOf(store.get([fork.worldId, fork.timelineId, fork.id])),
        ]);
        return { keyPath: store.keyPath, original, copied };
      });
      const [rows, retainedEvent, version] = await Promise.all([Promise.all(entities), originalEvent, schema, complete]);
      return { rows, retainedEvent, version, databaseVersion: db.version };
    } finally {
      db.close();
    }
  }, { caches, record, event });

  expect(migrated.databaseVersion).toBe(6);
  expect(migrated.version).toMatchObject({ version: 6, migrations: ["builtin:5-6-scope-entity-cache-primary-keys"] });
  expect(migrated.retainedEvent).toEqual(event);
  expect(migrated.rows).toEqual(caches.map(() => ({
    keyPath: ["worldId", "timelineId", "id"],
    original: record,
    copied: { ...record, timelineId: "fork", value: "new" },
  })));
});
