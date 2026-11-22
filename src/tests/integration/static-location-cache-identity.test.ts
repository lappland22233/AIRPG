import { beforeEach, describe, expect, it } from "vitest";
import { checksumOf } from "@/db/checksum";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { persistState, rollbackTimeline } from "@/modules/save/timeline-manager";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

describe("静态地点的缓存 ID", () => {
  beforeEach(resetDatabase);

  it("新时间线无快照重开时，与原缓存逐个匹配", async () => {
    const runtime = await startTemplateWorld(testWorld());
    const { worldId, timelineId } = runtime;
    expect(await snapshotsRepository.byTimeline(timelineId)).toEqual([]);

    const reloaded = (await GameRuntime.load(worldId, timelineId))!;
    for (const [locationId, location] of reloaded.getState().locationRuntime) {
      expect(location.id).toBe(`loc-rt-${locationId}`);
      expect(await locationsRepository.getScoped(worldId, timelineId, location.id)).toEqual(location);
    }
  });

  it("无快照旧缓存只提供静态地点的 ID，回档后继续使用该 ID", async () => {
    const runtime = await startTemplateWorld(testWorld());
    const { worldId, timelineId } = runtime;
    const locationId = runtime.getPlayer()!.locationId;
    const location = runtime.getState().locationRuntime.get(locationId)!;
    const cutoff = runtime.committedFence.seq;
    const legacyId = "8f9b106e-195f-4231-9082-fda3bf059774";

    await locationsRepository.deleteScoped(worldId, timelineId, location.id);
    await locationsRepository.put({ ...location, id: legacyId, visitedCount: 999, discovered: !location.discovered });
    const before = (await GameRuntime.load(worldId, timelineId))!;
    expect(before.getState().locationRuntime.get(locationId)).toEqual({ ...location, id: legacyId });

    await before.submit({ type: "rest", actorId: before.getPlayer()!.id, parameters: { hours: 1 } });
    await rollbackTimeline(worldId, timelineId, cutoff);
    expect(await locationsRepository.getScoped(worldId, timelineId, legacyId)).toEqual({ ...location, id: legacyId });
    expect(await locationsRepository.getScoped(worldId, timelineId, location.id)).toBeUndefined();
    expect((await GameRuntime.load(worldId, timelineId))?.getState().locationRuntime.get(locationId)?.id).toBe(legacyId);
  });

  it("旧快照的地点 ID 优先于同一作用域缓存，恢复未列出的地点时使用稳定默认 ID", async () => {
    const runtime = await startTemplateWorld(testWorld());
    const { worldId, timelineId } = runtime;
    const locationId = runtime.getPlayer()!.locationId;
    const location = runtime.getState().locationRuntime.get(locationId)!;
    const other = [...runtime.getState().locationRuntime.values()].find((entry) => entry.locationId !== locationId)!;
    const legacySnapshotId = "5e117365-a722-4388-9888-2b36280aa023";
    const legacyCacheId = "8f9b106e-195f-4231-9082-fda3bf059774";

    const snapshot = (await createSnapshot(runtime, "manual"))!;
    snapshot.state.locations = [{ ...location, id: legacySnapshotId }];
    snapshot.checksum = await checksumOf(snapshot.state);
    await snapshotsRepository.put(snapshot);
    await locationsRepository.deleteScoped(worldId, timelineId, location.id);
    await locationsRepository.put({ ...location, id: legacyCacheId });
    await locationsRepository.deleteScoped(worldId, timelineId, other.id);
    const head = (await gameStatesRepository.getHead(worldId, timelineId))!;
    await gameStatesRepository.putHead({ ...head, entityCacheVersion: undefined });

    const loaded = (await GameRuntime.load(worldId, timelineId))!;
    expect(loaded.getState().locationRuntime.get(locationId)).toEqual({ ...location, id: legacySnapshotId });
    expect(loaded.getState().locationRuntime.get(other.locationId)?.id).toBe(`loc-rt-${other.locationId}`);
    await persistState(loaded);

    expect(await locationsRepository.getScoped(worldId, timelineId, legacySnapshotId)).toEqual({ ...location, id: legacySnapshotId });
    expect(await locationsRepository.getScoped(worldId, timelineId, legacyCacheId)).toBeUndefined();
    expect(await locationsRepository.getScoped(worldId, timelineId, other.id)).toBeDefined();
  });
});
