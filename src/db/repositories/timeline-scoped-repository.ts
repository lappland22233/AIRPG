/**
 * 具有世界与时间线作用域的 Repository 基类（阶段六结构重构）。
 * 消除 characters / locations / items / quests 仓库的重复样板代码。
 */

import type { TimelineId, WorldId } from "@/types";
import { requestToPromise, runInStore } from "../indexed-db";
import { entityCacheKey, type EntityCacheStoreName } from "../entity-cache-key";
import { BaseRepository, type Entity } from "./base-repository";

export interface TimelineScopedEntity extends Entity {
  worldId: WorldId;
  timelineId: TimelineId;
}

export class TimelineScopedRepository<T extends TimelineScopedEntity> extends BaseRepository<T> {
  constructor(storeName: EntityCacheStoreName) {
    super(storeName);
  }

  getScoped(worldId: WorldId, timelineId: TimelineId, id: string): Promise<T | undefined> {
    return runInStore(this.storeName, "readonly", (store) =>
      requestToPromise(store.get(entityCacheKey(worldId, timelineId, id)) as IDBRequest<T | undefined>));
  }

  async deleteScoped(worldId: WorldId, timelineId: TimelineId, id: string): Promise<void> {
    await runInStore(this.storeName, "readwrite", (store) => {
      store.delete(entityCacheKey(worldId, timelineId, id));
    });
  }

  /** 按世界与时间线查询实体列表 */
  byTimeline(worldId: WorldId, timelineId: TimelineId): Promise<T[]> {
    return this.byIndex("worldId_timelineId", [worldId, timelineId]);
  }

  /** Legacy callers may omit scope only if the entity ID is unambiguous. */
  override get(id: string): Promise<T | undefined> {
    return runInStore(this.storeName, "readonly", async (store) => {
      const matches = await requestToPromise(store.index("id").getAll(id, 2) as IDBRequest<T[]>);
      if (matches.length > 1) throw new Error(`实体 ${id} 存在于多个世界或时间线，请指定查询范围。`);
      return matches[0];
    });
  }

  override delete(id: string): Promise<void> {
    return this.deleteMany([id]);
  }

  override async deleteMany(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await runInStore(this.storeName, "readwrite", async (store) => {
      const index = store.index("id");
      const keys = await Promise.all(ids.map(async (id) => {
        const matches = await requestToPromise(index.getAllKeys(id, 2));
        if (matches.length > 1) throw new Error(`实体 ${id} 存在于多个世界或时间线，请指定删除范围。`);
        return matches[0];
      }));
      for (const key of keys) if (key !== undefined) store.delete(key);
    });
  }
}

