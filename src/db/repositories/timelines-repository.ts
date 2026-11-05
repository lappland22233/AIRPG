/**
 * 时间线仓库。
 * 时间线 ID 形如 `${worldId}:main` / `${worldId}:<uuid>`，保证跨世界唯一；
 * "main" 后缀即主时间线语义。
 */

import type { TimelineMeta, WorldId } from "@/types/save";
import { BaseRepository } from "./base-repository";

export function mainTimelineId(worldId: WorldId): string {
  return `${worldId}:main`;
}

export class TimelinesRepository extends BaseRepository<TimelineMeta> {
  constructor() {
    super("timelines");
  }

  async byWorld(worldId: WorldId): Promise<TimelineMeta[]> {
    return this.byIndex("worldId", worldId);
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
