/**
 * 具有世界与时间线作用域的 Repository 基类（阶段六结构重构）。
 * 消除 characters / locations / items / quests 仓库的重复样板代码。
 */

import type { TimelineId, WorldId } from "@/types";
import { BaseRepository, type Entity } from "./base-repository";
import type { StoreName } from "../schema";

export interface TimelineScopedEntity extends Entity {
  worldId: WorldId;
  timelineId: TimelineId;
}

export class TimelineScopedRepository<T extends TimelineScopedEntity> extends BaseRepository<T> {
  constructor(storeName: StoreName) {
    super(storeName);
  }

  /** 按世界与时间线查询实体列表 */
  async byTimeline(worldId: WorldId, timelineId: string): Promise<T[]> {
    const all = await this.byIndex("worldId", worldId);
    return all.filter((entry) => entry.timelineId === timelineId);
  }
}

