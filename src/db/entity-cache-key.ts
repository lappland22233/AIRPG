export const ENTITY_CACHE_VERSION = 6;
export const ENTITY_CACHE_STORES = ["characters", "locations", "items", "quests"] as const;
export type EntityCacheStoreName = (typeof ENTITY_CACHE_STORES)[number];

export const ENTITY_CACHE_KEY_PATH = ["worldId", "timelineId", "id"];

export function entityCacheKey(worldId: string, timelineId: string, id: string): [string, string, string] {
  return [worldId, timelineId, id];
}
