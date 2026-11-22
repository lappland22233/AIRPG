import { beforeEach, describe, expect, it, vi } from "vitest";
import { eventsRepository } from "@/db/repositories/events-repository";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetAllLocalData } from "@/modules/save/maintenance-service";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { rollbackTimeline } from "@/modules/save/timeline-manager";
import type { GameEvent } from "@/types";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

function rest(runtime: GameRuntime, hours: number) {
  return runtime.submit({ type: "rest", actorId: runtime.getPlayer()!.id, parameters: { hours } });
}

describe("时间线提交的一致性", () => {
  beforeEach(resetDatabase);

  it("旧运行时不能覆盖另一标签提交的行动，按新状态重载后可继续", async () => {
    const live = await startTemplateWorld(testWorld());
    const stale = (await GameRuntime.load(live.worldId))!;
    const start = stale.getWorldTime();
    await rest(live, 1);
    await expect(rest(stale, 2)).rejects.toThrow(/写入冲突.*刷新/);
    expect(stale.getWorldTime()).toBe(start);
    const refreshed = (await GameRuntime.load(live.worldId))!;
    await rest(refreshed, 2);
    expect((await GameRuntime.load(live.worldId))?.getWorldTime()).toBe(start + 180);
  });

  it("回档后重用序号时拒绝陈旧提交和手动快照", async () => {
    const live = await startTemplateWorld(testWorld());
    const anchor = live.getState().lastEventSeq;
    const start = live.getWorldTime();
    await rest(live, 1);
    const abandoned = (await GameRuntime.load(live.worldId))!;
    await rollbackTimeline(live.worldId, live.timelineId, anchor);
    const replacement = (await GameRuntime.load(live.worldId))!;
    await rest(replacement, 2);
    expect(replacement.getState().lastEventSeq).toBe(abandoned.getState().lastEventSeq);
    await expect(createSnapshot(abandoned, "manual")).rejects.toThrow("写入冲突");
    await expect(rest(abandoned, 1)).rejects.toThrow("写入冲突");
    expect(await snapshotsRepository.latest(live.timelineId)).toBeUndefined();
    expect((await GameRuntime.load(live.worldId))?.getWorldTime()).toBe(start + 120);
  });

  it("回档到零后能从原世界正常开局，旧会话不能抢写", async () => {
    const world = testWorld();
    const abandoned = await startTemplateWorld(world);
    await rollbackTimeline(abandoned.worldId, abandoned.timelineId, 0);
    expect(await GameRuntime.load(world.id)).toBeNull();
    const restarted = await GameRuntime.startNewGame(world, { name: "重新开局" }, { requireExistingWorld: true });
    expect(restarted.getPlayer()?.name).toBe("重新开局");
    await expect(rest(abandoned, 1)).rejects.toThrow("写入冲突");
    expect((await GameRuntime.load(world.id))?.getPlayer()?.id).toBe(restarted.getPlayer()?.id);
  });

  it("清空后旧实例不能重建已删除的记录", async () => {
    const world = testWorld();
    const old = await startTemplateWorld(world);
    await resetAllLocalData();
    await expect(rest(old, 1)).rejects.toThrow("写入冲突");
    await expect(createSnapshot(old, "manual")).rejects.toThrow("写入冲突");
    await expect(GameRuntime.startNewGame(world, { name: "旅者" }, { requireExistingWorld: true })).rejects.toThrow("写入冲突");
    expect(await worldsRepository.get(world.id)).toBeUndefined();
    expect(await eventsRepository.byTimeline(old.timelineId)).toEqual([]);
    expect(await gameStatesRepository.getHead(old.worldId, old.timelineId)).toBeUndefined();
  });

  it("名册中途写入失败时不发布半成品，重试后只有一套角色和事件", async () => {
    const world = testWorld();
    await worldsRepository.put(world);
    const timelineId = `${world.id}:main`;
    const original = IDBObjectStore.prototype.add;
    const fail = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
      const event = value as GameEvent;
      if (this.name === "events" && event.type === "CHARACTER_SPAWNED" && event.seq === 2) {
        throw new Error("模拟名册写入失败");
      }
      return original.call(this, value, key);
    });
    try {
      await expect(GameRuntime.startNewGame(world, { name: "旅者" })).rejects.toThrow("模拟名册写入失败");
    } finally {
      fail.mockRestore();
    }
    expect(await eventsRepository.byTimeline(timelineId)).toEqual([]);
    expect(await timelinesRepository.get(timelineId)).toBeUndefined();
    expect(await GameRuntime.load(world.id)).toBeNull();
    const live = await GameRuntime.startNewGame(world, { name: "旅者" });
    expect(live.getState().characters.size).toBe((world.npcs?.length ?? 0) + 1);
    expect((await GameRuntime.load(world.id))?.getState().turnCount).toBe(0);
  });
});
