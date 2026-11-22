import { beforeEach, describe, expect, it, vi } from "vitest";
import { charactersRepository } from "@/db/repositories/characters-repository";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { itemsRepository } from "@/db/repositories/items-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { questsRepository } from "@/db/repositories/quests-repository";
import { mainTimelineId, timelinesRepository } from "@/db/repositories/timelines-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { purgeTimelineCascade, purgeWorldCascade } from "@/modules/save/cascade-delete-service";
import { exportSaveJson, importSaveFile } from "@/modules/save/save-service";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { computeSaveChecksum } from "@/modules/save/save-validator";
import { createBranch, persistState, rollbackTimeline } from "@/modules/save/timeline-manager";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { SaveFile } from "@/types";

describe("实体投影按世界和时间线隔离", () => {
  beforeEach(resetDatabase);

  it("同业务 ID 的主线、分支及 v4 导入副本可各自查询、结算、回档与删除", async () => {
    const world = testWorld();
    const main = await startTemplateWorld(world);
    const actorId = main.getPlayer()!.id;
    const potion = world.items.find((item) => item.consumable)!;
    await main.submit({ type: "grant_item", actorId, parameters: { itemId: potion.id, quantity: 2 } });
    const initial = main.getState();
    const itemId = [...initial.itemInstances.values()].find((item) => item.itemId === potion.id)!.id;
    const questId = [...initial.quests.values()].find((quest) => quest.status === "available")!.id;
    const destination = world.locations[1].id;
    const locationId = initial.locationRuntime.get(destination)!.id;
    const checkpoint = (await createSnapshot(main, "manual"))!;
    const branch = await createBranch(world.id, main.timelineId, checkpoint.seq, { label: "独立分支" });

    const legacy = JSON.parse(await exportSaveJson(world.id, branch.id)) as SaveFile;
    expect(legacy.formatVersion).toBe(4);
    for (const snapshot of legacy.snapshots) delete snapshot.sourceEventId;
    legacy.checksum = await computeSaveChecksum(legacy);
    const imported = await importSaveFile(legacy);
    expect(imported.renamed).toBe(true);
    const importedMain = mainTimelineId(imported.worldId);
    expect(imported.timelineId).not.toBe(importedMain);

    function projections(worldId: string, timelineId: string) {
      return Promise.all([
        charactersRepository.getScoped(worldId, timelineId, actorId),
        itemsRepository.getScoped(worldId, timelineId, itemId),
        questsRepository.getScoped(worldId, timelineId, questId),
        locationsRepository.getScoped(worldId, timelineId, locationId),
      ]);
    }
    const scopes = [
      [world.id, main.timelineId],
      [world.id, branch.id],
      [imported.worldId, importedMain],
      [imported.worldId, imported.timelineId],
    ] as const;
    const originals = await Promise.all(scopes.map(([worldId, timelineId]) => projections(worldId, timelineId)));
    for (const [index, [worldId, timelineId]] of scopes.entries()) {
      expect(originals[index].map((record) => record?.id)).toEqual([actorId, itemId, questId, locationId]);
      expect(originals[index].every((record) => record?.worldId === worldId && record.timelineId === timelineId)).toBe(true);
      expect((await gameStatesRepository.getHead(worldId, timelineId))?.entityCacheVersion).toBe(6);
    }

    const fork = (await GameRuntime.load(world.id, branch.id))!;
    await fork.submit({ type: "accept_quest", actorId, parameters: { questId } });
    await fork.submit({ type: "move", actorId, parameters: { toLocationId: destination } });
    await fork.submit({ type: "use_item", actorId, parameters: { itemId: potion.id, quantity: 2 } });
    const extra = createNpcCharacter(world, branch.id, { locationId: destination, name: "分支新增角色" });
    await fork.spawnCharacter(extra);
    const [player, item, quest, location] = await projections(world.id, branch.id);
    expect(player?.locationId).toBe(destination);
    expect(item).toBeUndefined();
    expect(quest?.status).toBe("active");
    expect(location?.visitedCount).toBeGreaterThan(0);
    expect(await charactersRepository.getScoped(world.id, branch.id, extra.id)).toBeDefined();

    for (const index of [0, 2, 3]) {
      const [worldId, timelineId] = scopes[index];
      expect(await projections(worldId, timelineId)).toEqual(originals[index]);
    }

    await rollbackTimeline(world.id, branch.id, checkpoint.seq);
    expect(await projections(world.id, branch.id)).toEqual(originals[1]);
    expect(await charactersRepository.getScoped(world.id, branch.id, extra.id)).toBeUndefined();
    await purgeTimelineCascade(world.id, branch.id);
    expect(await projections(world.id, branch.id)).toEqual([undefined, undefined, undefined, undefined]);
    expect(await projections(world.id, main.timelineId)).toEqual(originals[0]);
    expect(await projections(imported.worldId, imported.timelineId)).toEqual(originals[3]);
    await purgeWorldCascade(imported.worldId);
    expect(await projections(imported.worldId, importedMain)).toEqual([undefined, undefined, undefined, undefined]);
    expect(await projections(imported.worldId, imported.timelineId)).toEqual([undefined, undefined, undefined, undefined]);
    expect(await projections(world.id, main.timelineId)).toEqual(originals[0]);
  });

  it("无快照重放使用原地点运行 ID，仅更新本线的地点条目", async () => {
    const world = testWorld();
    const main = await startTemplateWorld(world);
    const destination = world.locations[1].id;
    const originalLocation = main.getState().locationRuntime.get(destination)!;
    const branch = await createBranch(world.id, main.timelineId, main.getState().lastEventSeq);
    const branchLocations = await locationsRepository.byTimeline(world.id, branch.id);
    const reloaded = (await GameRuntime.load(world.id, main.timelineId))!;
    const replayLocation = reloaded.getState().locationRuntime.get(destination)!;
    expect(replayLocation.id).toBe(originalLocation.id);

    await reloaded.submit({ type: "move", actorId: reloaded.getPlayer()!.id, parameters: { toLocationId: destination } });

    const mainLocations = await locationsRepository.byTimeline(world.id, main.timelineId);
    expect(mainLocations).toHaveLength(world.locations.length);
    expect(mainLocations.filter((location) => location.locationId === destination)).toEqual([
      expect.objectContaining({ id: replayLocation.id, visitedCount: 1 }),
    ]);
    expect(await locationsRepository.getScoped(world.id, main.timelineId, originalLocation.id)).toMatchObject({ visitedCount: 1 });
    expect(await locationsRepository.byTimeline(world.id, branch.id)).toEqual(branchLocations);
  });

  it("同一个旧时间线被并发加载时只重建一次缓存并保持原 fence", async () => {
    const world = testWorld();
    const main = await startTemplateWorld(world);
    const { timelineId } = main;
    const head = (await gameStatesRepository.getHead(world.id, timelineId))!;
    const locationId = world.locations[0].id;
    const previousId = main.getState().locationRuntime.get(locationId)!.id;
    await locationsRepository.deleteScoped(world.id, timelineId, previousId);
    await gameStatesRepository.put({ ...head, entityCacheVersion: undefined });
    const [first, second] = await Promise.all([
      GameRuntime.load(world.id, timelineId),
      GameRuntime.load(world.id, timelineId),
    ]);
    expect(first!.committedFence).toEqual(second!.committedFence);
    const firstLocation = first!.getState().locationRuntime.get(locationId)!;
    const secondLocation = second!.getState().locationRuntime.get(locationId)!;
    expect(firstLocation.id).toBe(secondLocation.id);

    await persistState(first!);
    await locationsRepository.put({ ...firstLocation, visitedCount: firstLocation.visitedCount + 1 });
    const rebuilt = await locationsRepository.byTimeline(world.id, timelineId);
    expect(rebuilt).toHaveLength(world.locations.length);
    expect(rebuilt).toContainEqual({ ...firstLocation, visitedCount: firstLocation.visitedCount + 1 });
    await persistState(second!);
    expect(await locationsRepository.byTimeline(world.id, timelineId)).toEqual(rebuilt);
    expect(await gameStatesRepository.getHead(world.id, timelineId)).toMatchObject({
      revision: head.revision, lastEventSeq: head.lastEventSeq, entityCacheVersion: 6,
    });
    await expect(first!.submit({ type: "rest", actorId: first!.getPlayer()!.id, parameters: { hours: 1 } }))
      .resolves.toMatchObject({ committed: true });
  });

  it.each(["branch", "import"] as const)("写入实体缓存失败时不发布 %s", async (operation) => {
    const world = testWorld();
    const main = await startTemplateWorld(world);
    const exported = await exportSaveJson(world.id, main.timelineId);
    const repositories = [charactersRepository, itemsRepository, questsRepository, locationsRepository, gameStatesRepository];
    const counts = await Promise.all(repositories.map((repository) => repository.count()));
    const originalAdd = IDBObjectStore.prototype.add;
    const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === "locations") throw new DOMException("模拟实体缓存写失败", "QuotaExceededError");
      return originalAdd.apply(this, args);
    });
    try {
      const transaction = operation === "branch"
        ? createBranch(world.id, main.timelineId, main.getState().lastEventSeq)
        : importSaveFile(exported);
      await expect(transaction).rejects.toThrow();
    } finally {
      add.mockRestore();
    }
    expect((await worldsRepository.getAll()).map((candidate) => candidate.id)).toEqual([world.id]);
    expect((await timelinesRepository.byWorld(world.id)).map((timeline) => timeline.id)).toEqual([main.timelineId]);
    expect(await locationsRepository.byTimeline(world.id, main.timelineId)).toHaveLength(world.locations.length);
    expect(await Promise.all(repositories.map((repository) => repository.count()))).toEqual(counts);
  });
});
