/**
 * 时间线仓库。
 * 时间线 ID 形如 `${worldId}:main` / `${worldId}:<uuid>`，保证跨世界唯一；
 * "main" 后缀即主时间线语义。
 */

import type { TimelineMeta, WorldId } from "@/types/save";
import { BaseRepository } from "./base-repository";
import { requestToPromise, runInTransaction } from "../indexed-db";
import { assertTimelineWrite, TIMELINE_WRITE_STORES, type TimelineWriteFence } from "../timeline-write-fence";

export function mainTimelineId(worldId: WorldId): string {
  return `${worldId}:main`;
}

export function roleplayTimelineId(worldId: WorldId): string {
  return `${worldId}:roleplay`;
}

export class TimelinesRepository extends BaseRepository<TimelineMeta> {
  constructor() {
    super("timelines");
  }

  async byWorld(worldId: WorldId): Promise<TimelineMeta[]> {
    return this.byIndex("worldId", worldId);
  }

  async startMemoryMaintenance(
    worldId: WorldId,
    timelineId: string,
    turnCount: number,
    interval: number,
    fence: TimelineWriteFence,
    signal: AbortSignal,
  ): Promise<TimelineMeta | undefined> {
    return runInTransaction(TIMELINE_WRITE_STORES, "readwrite", async (tx) => {
      await assertTimelineWrite(tx, worldId, timelineId, fence);
      const store = tx.objectStore("timelines");
      const timeline = await requestToPromise<TimelineMeta | undefined>(store.get(timelineId));
      if (signal.aborted || !timeline || turnCount - (timeline.lastMemoryMaintenanceTurn ?? 0) < interval) return;
      const updated = { ...timeline, lastMemoryMaintenanceTurn: turnCount };
      store.put(updated);
      return updated;
    });
  }

  async ensureMain(worldId: WorldId): Promise<TimelineMeta> {
    const id = mainTimelineId(worldId);
    const existing = await this.get(id);
    if (existing) return existing;
    const main: TimelineMeta = { id, worldId, createdAt: Date.now(), label: "主时间线" };
    await this.put(main);
    return main;
  }
}

export const timelinesRepository = new TimelinesRepository();
