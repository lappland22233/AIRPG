/** 将复制出的事件与快照绑定到新的世界、时间线和事件 ID。 */
import { deepClone } from "@/db/clone";
import type { CharacterState } from "@/types/character";
import type { GameEvent } from "@/types/events";
import type { SerializedGameState } from "@/types/save";

function mapped(id: string, ids: Map<string, string>): string {
  return ids.get(id) ?? id;
}

function remapCharacter(character: CharacterState, worldId: string, timelineId: string, ids: Map<string, string>): void {
  character.worldId = worldId;
  character.timelineId = timelineId;
  if (character.deathInfo) character.deathInfo.eventId = mapped(character.deathInfo.eventId, ids);
  for (const effect of character.statusEffects ?? []) effect.sourceEventId = mapped(effect.sourceEventId, ids);
  for (const knowledge of character.knowledge ?? []) knowledge.sourceEventId = mapped(knowledge.sourceEventId, ids);
  for (const relation of Object.values(character.relationships ?? {})) {
    relation.sourceEventIds = (relation.sourceEventIds ?? []).map((id) => mapped(id, ids));
  }
}

export function remapEventReferences(event: GameEvent, worldId: string, timelineId: string, ids: Map<string, string>): GameEvent {
  const copy = deepClone(event);
  copy.id = mapped(copy.id, ids);
  copy.timelineId = timelineId;
  if (copy.causationIds) copy.causationIds = copy.causationIds.map((id) => mapped(id, ids));
  if (typeof copy.payload.sourceEventId === "string") copy.payload.sourceEventId = mapped(copy.payload.sourceEventId, ids);
  if (copy.type === "CHARACTER_SPAWNED" && copy.payload.character && typeof copy.payload.character === "object") {
    remapCharacter(copy.payload.character as CharacterState, worldId, timelineId, ids);
  }
  if (copy.type === "COMBAT_SESSION_UPDATED" && copy.payload.session && typeof copy.payload.session === "object") {
    Object.assign(copy.payload.session, { worldId, timelineId });
  }
  return copy;
}

export function remapSnapshotState(state: SerializedGameState, worldId: string, timelineId: string, ids: Map<string, string>): SerializedGameState {
  const copy = deepClone(state);
  for (const character of copy.characters) remapCharacter(character, worldId, timelineId, ids);
  for (const quest of copy.quests) {
    quest.worldId = worldId;
    quest.timelineId = timelineId;
    for (const entry of quest.history ?? []) entry.eventId = mapped(entry.eventId, ids);
  }
  for (const item of copy.items) {
    item.worldId = worldId;
    item.timelineId = timelineId;
    item.sourceEventId = mapped(item.sourceEventId, ids);
    for (const entry of item.history ?? []) entry.eventId = mapped(entry.eventId, ids);
  }
  for (const location of copy.locations) {
    location.worldId = worldId;
    location.timelineId = timelineId;
    location.occurredEventIds = (location.occurredEventIds ?? []).map((id) => mapped(id, ids));
  }
  for (const promise of copy.promises ?? []) promise.sourceEventId = mapped(promise.sourceEventId, ids);
  if (copy.combatSession) Object.assign(copy.combatSession, { worldId, timelineId });
  return copy;
}
