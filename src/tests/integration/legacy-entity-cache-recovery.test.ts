import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useGameStore } from "@/app/stores/game";
import { ENTITY_CACHE_VERSION } from "@/db/entity-cache-key";
import { charactersRepository } from "@/db/repositories/characters-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createBranch } from "@/modules/save/timeline-manager";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

describe("旧版时间线实体缓存补齐", () => {
  beforeEach(async () => {
    await resetDatabase();
    setActivePinia(createPinia());
  });

  it("打开旧时间线补回曾被分支覆盖的角色，保留分支、事件和状态头修订号", async () => {
    const world = testWorld();
    const main = await startTemplateWorld(world);
    const playerId = main.getPlayer()!.id;
    const events = await eventsRepository.byTimeline(main.timelineId);
    const branch = await createBranch(world.id, main.timelineId, main.committedFence.seq, { label: "旧分支" });
    const branchBefore = await charactersRepository.getScoped(world.id, branch.id, playerId);
    const head = (await gameStatesRepository.getHead(world.id, main.timelineId))!;
    await gameStatesRepository.putHead({ ...head, entityCacheVersion: undefined });
    await charactersRepository.deleteScoped(world.id, main.timelineId, playerId);
    expect(branchBefore).toBeDefined();
    expect(await charactersRepository.getScoped(world.id, main.timelineId, playerId)).toBeUndefined();

    const game = useGameStore();
    await game.ensureGame(world.id, main.timelineId);
    expect(game.error).toBeNull();
    expect(game.player?.id).toBe(playerId);
    expect(await charactersRepository.getScoped(world.id, main.timelineId, playerId)).toMatchObject({
      id: playerId, worldId: world.id, timelineId: main.timelineId,
    });
    expect(await charactersRepository.getScoped(world.id, branch.id, playerId)).toEqual(branchBefore);
    expect(await eventsRepository.byTimeline(main.timelineId)).toEqual(events);
    expect(await gameStatesRepository.getHead(world.id, main.timelineId)).toMatchObject({
      revision: head.revision, lastEventSeq: head.lastEventSeq, entityCacheVersion: ENTITY_CACHE_VERSION,
    });
    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
  });

  it("日志有缺口且末尾仍与旧状态头相符时，跳过重建并拒绝提交", async () => {
    const world = testWorld();
    const main = await startTemplateWorld(world);
    const events = (await eventsRepository.byTimeline(main.timelineId)).sort((a, b) => a.seq - b.seq);
    expect(events.length).toBeGreaterThan(1);
    const head = (await gameStatesRepository.getHead(world.id, main.timelineId))!;
    await gameStatesRepository.putHead({ ...head, entityCacheVersion: undefined });
    await eventsRepository.delete(events[1].id);
    const damagedEvents = await eventsRepository.byTimeline(main.timelineId);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const loaded = await GameRuntime.load(world.id, main.timelineId);
      expect(loaded?.committedFence.seq).toBe(head.lastEventSeq);
      expect(loaded?.needsEntityCacheRebuild).toBe(false);
      await expect(loaded!.submit({
        type: "rest", actorId: loaded!.getPlayer()!.id, parameters: { hours: 1 },
      })).rejects.toThrow(/事件日志不完整/);
      expect(await eventsRepository.byTimeline(main.timelineId)).toEqual(damagedEvents);
      expect((await gameStatesRepository.getHead(world.id, main.timelineId))?.entityCacheVersion).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it("不能用另一个世界的时间线重放当前世界", async () => {
    const world = testWorld();
    const other = testWorld();
    await startTemplateWorld(world);
    const otherRuntime = await startTemplateWorld(other);

    expect(await GameRuntime.load(world.id, otherRuntime.timelineId)).toBeNull();
    expect(await GameRuntime.load(other.id, otherRuntime.timelineId)).not.toBeNull();
  });
});
