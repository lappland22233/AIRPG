import { afterEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { openDatabase, requestToPromise, resetDbSingletonForTests } from "@/db/indexed-db";
import { DB_NAME, DB_VERSION } from "@/db/schema";

afterEach(() => {
  resetDbSingletonForTests();
  vi.unstubAllGlobals();
});

describe("数据库升级恢复", () => {
  it("关闭阻塞连接后可在同一页面重试", async () => {
    const factory = new IDBFactory();
    vi.stubGlobal("indexedDB", factory);
    resetDbSingletonForTests();
    const oldConnection = await requestToPromise(factory.open(DB_NAME, DB_VERSION - 1));
    await expect(openDatabase()).rejects.toMatchObject({ kind: "blocked" });
    oldConnection.close();
    const db = await openDatabase();
    expect(db.version).toBe(DB_VERSION);
    db.close();
  });
});
