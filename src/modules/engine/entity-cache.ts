import { deepClone } from "@/db/clone";
import { requestToPromise } from "@/db/indexed-db";
import type { EntityCacheStoreName } from "@/db/entity-cache-key";
import type { GameState } from "./game-state";

export interface CacheEntity {
  id: string;
  worldId: string;
  timelineId: string;
}

type CacheScope = Pick<GameState, "worldId" | "timelineId">;

function projections(state: GameState): Array<readonly [EntityCacheStoreName, Iterable<CacheEntity>]> {
  return [
    ["characters", state.characters.values()],
    ["quests", state.quests.values()],
    ["items", state.itemInstances.values()],
    ["locations", state.locationRuntime.values()],
  ];
}

export function scopedCacheEntity<T extends CacheEntity>(scope: CacheScope, entity: T): T {
  return deepClone({ ...entity, worldId: scope.worldId, timelineId: scope.timelineId });
}

/** A new timeline publishes its projections in the same transaction as its event log. */
export function addEntityCache(tx: IDBTransaction, state: GameState): void {
  for (const [name, entities] of projections(state)) {
    const store = tx.objectStore(name);
    for (const entity of entities) store.add(scopedCacheEntity(state, entity));
  }
}

/** Replace one timeline's projections, including removal of entities absent from replay. */
export async function replaceEntityCache(tx: IDBTransaction, state: GameState, signal?: AbortSignal): Promise<void> {
  await Promise.all(projections(state).map(async ([name, entities]) => {
    const store = tx.objectStore(name);
    const existing = await requestToPromise(store.index("worldId_timelineId").getAllKeys([state.worldId, state.timelineId]));
    signal?.throwIfAborted();
    const records = [...entities];
    const validIds = new Set(records.map((entity) => entity.id));
    for (const key of existing) {
      if (!validIds.has((key as [string, string, string])[2])) store.delete(key);
    }
    for (const entity of records) store.put(scopedCacheEntity(state, entity));
  }));
}
