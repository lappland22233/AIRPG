import { beforeEach, describe, expect, it, vi } from "vitest";
import { entityCacheKey } from "@/db/entity-cache-key";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createBranch } from "@/modules/save/timeline-manager";
import { purgeTimelineCascade, purgeWorldCascade } from "@/modules/save/cascade-delete-service";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

const worldId = "world-1";
const timelineId = "world-1:main";
const scope = { worldId, timelineId };

const fixtureRows: Array<[StoreName, { id: string; [key: string]: unknown }]> = [
  ["worlds", { id: worldId }],
  ["timelines", { id: timelineId, worldId }],
  ["events", { id: "e-1", seq: 1, ...scope }],
  ["events", { id: "e-2", seq: 2, ...scope }],
  ["snapshots", { id: "s-1", seq: 1, ...scope }],
  ["memories", { id: "m-1", status: "active", ...scope }],
  ["narrativeHistory", { id: "n-1", seq: 1, ...scope }],
  ["aiProposals", { id: "p-1", ...scope }],
  ["summaries", { id: "sum-1", fromSeq: 1, ...scope }],
  ["gameStates", { id: "head-1", ...scope }],
  ["characters", { id: "char-1", ...scope }],
  ["locations", { id: "loc-1", ...scope }],
  ["items", { id: "item-1", ...scope }],
  ["quests", { id: "quest-1", ...scope }],
  ["saveSlots", { id: "slot-1", ...scope }],
  ["aiConfigs", { id: "cfg-1", worldId }],
  ["pluginData", { id: "pdata-1", worldId }],
  ["requestLogs", { id: "log-1", worldId, createdAt: 1 }],
];

function seedRows(rows = fixtureRows): Promise<void> {
  return runInTransaction([...new Set(rows.map(([name]) => name))], "readwrite", (tx) => {
    for (const [name, record] of rows) tx.objectStore(name).add(record);
  });
}

function readRows(rows = fixtureRows): Promise<unknown[]> {
  return runInTransaction([...new Set(rows.map(([name]) => name))], "readonly", (tx) =>
    Promise.all(rows.map(([name, record]) => {
      const store = tx.objectStore(name);
      const key = Array.isArray(store.keyPath)
        ? entityCacheKey(String(record.worldId), String(record.timelineId), record.id)
        : record.id;
      return requestToPromise(store.get(key));
    })),
  );
}

describe("原子级联删除", () => {
  beforeEach(resetDatabase);

  it("无时间线时仍删除世界定义与日志，其他世界保持原样", async () => {
    const rows: typeof fixtureRows = [
      fixtureRows[0], fixtureRows.at(-1)!,
      ["requestLogs", { id: "unrelated", worldId: "world-2", createdAt: 1 }],
    ];
    await seedRows(rows);
    expect(await purgeWorldCascade(worldId)).toMatchObject({ worldId, timelinesDeleted: 0, requestLogsDeleted: 1 });
    expect(await readRows(rows)).toEqual([undefined, undefined, rows[2][1]]);
  });

  it("完整删除世界所属时间线及各仓库记录", async () => {
    await seedRows();
    expect(await purgeWorldCascade(worldId)).toEqual({
      worldId, timelinesDeleted: 1, eventsDeleted: 2, snapshotsDeleted: 1, memoriesDeleted: 1,
      narrativesDeleted: 1, proposalsDeleted: 1, requestLogsDeleted: 1, gameStatesDeleted: 1,
      saveSlotsDeleted: 1, charactersDeleted: 1, locationsDeleted: 1, itemsDeleted: 1,
      questsDeleted: 1, summariesDeleted: 1, aiConfigsDeleted: 1, pluginDataDeleted: 1,
    });
    expect(await readRows()).toEqual(fixtureRows.map(() => undefined));
  });

  it("清理最后阶段遇到写入故障时保留全部原始记录", async () => {
    await seedRows();
    const realDelete = IDBObjectStore.prototype.delete;
    const fail = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name === "worlds") throw new Error("模拟删除失败");
      return realDelete.call(this, key);
    });
    try {
      await expect(purgeWorldCascade(worldId)).rejects.toThrow("模拟删除失败");
    } finally {
      fail.mockRestore();
    }
    expect(await readRows()).toEqual(fixtureRows.map(([, record]) => record));
  });

  it("只删除目标分支并解除子分支依赖，陈旧运行时无法追加事件", async () => {
    const runtime = await startTemplateWorld(testWorld());
    const checkpoint = runtime.getState().lastEventSeq;
    const branch = await createBranch(runtime.worldId, runtime.timelineId, checkpoint);
    const child = await createBranch(runtime.worldId, branch.id, checkpoint);
    const stale = (await GameRuntime.load(runtime.worldId, branch.id))!;
    const report = await purgeTimelineCascade(runtime.worldId, branch.id);
    expect(report.timelineDeleted).toBe(true);
    expect(report.eventsDeleted).toBe(checkpoint);
    await expect(stale.submit({ type: "rest", actorId: stale.getPlayer()!.id, parameters: { hours: 1 } })).rejects.toThrow(/其他标签页/);
    const [deletedBranch, childRow] = await runInTransaction(["timelines", "events"], "readonly", (tx) => {
      const range = IDBKeyRange.bound([branch.id, -Infinity], [branch.id, Infinity]);
      return Promise.all([
        requestToPromise(tx.objectStore("events").index("timelineId_seq").count(range)),
        requestToPromise(tx.objectStore("timelines").get(child.id)),
      ]);
    });
    expect(deletedBranch).toBe(0);
    expect(childRow.parentTimelineId).toBeUndefined();
    expect((await GameRuntime.load(runtime.worldId, child.id))?.getPlayer()).toBeDefined();
    expect((await GameRuntime.load(runtime.worldId, runtime.timelineId))?.getPlayer()).toBeDefined();
  });
});
