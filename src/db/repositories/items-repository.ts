/**
 * 物品实例仓库。
 */

import type { ItemInstance, WorldId } from "@/types";
import { BaseRepository } from "./base-repository";

export class ItemsRepository extends BaseRepository<ItemInstance> {
  constructor() {
    super("items");
  }

  async byTimeline(worldId: WorldId, timelineId: string): Promise<ItemInstance[]> {
    const all = await this.byIndex("worldId", worldId);
    return all.filter((i) => i.timelineId === timelineId);
  }
}

export const itemsRepository = new ItemsRepository();
