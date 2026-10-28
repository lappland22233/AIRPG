import type { GameState } from "./game-state";

/** Privacy lasts while the player remains in the scene; afterward the room is a normal location. */
export function privateSceneBlocksEntry(state: GameState, destinationId: string, characterId: string): boolean {
  const location = state.world.locations.find((item) => item.id === destinationId);
  const scene = location?.privateScene;
  if (!scene) return false;
  const player = [...state.characters.values()].find((character) => character.kind === "player");
  return player?.locationId === destinationId && !scene.participantIds.includes(characterId) && player.id !== characterId;
}
