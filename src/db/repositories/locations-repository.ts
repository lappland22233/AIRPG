/**
 * 地点运行时状态仓库。
 */

import type { LocationRuntime, WorldId } from "@/types";
import { BaseRepository } from "./base-repository";

export class LocationsRepository extends BaseRepository<LocationRuntime> {
  constructor() {
    super("locations");
  }

  async byTimeline(worldId: WorldId, timelineId: string): Promise<LocationRuntime[]> {
    const all = await this.byIndex("worldId", worldId);
    return all.filter((l) => l.timelineId === timelineId);
  }
}

export const locationsRepository = new LocationsRepository();
