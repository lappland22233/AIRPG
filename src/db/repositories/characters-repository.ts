/**
 * 角色仓库。
 */

import type { CharacterState, WorldId } from "@/types";
import { BaseRepository } from "./base-repository";

export class CharactersRepository extends BaseRepository<CharacterState> {
  constructor() {
    super("characters");
  }

  async byTimeline(worldId: WorldId, timelineId: string): Promise<CharacterState[]> {
    const all = await this.byIndex("worldId", worldId);
    return all.filter((c) => c.timelineId === timelineId);
  }

  async player(worldId: WorldId, timelineId: string): Promise<CharacterState | undefined> {
    return (await this.byTimeline(worldId, timelineId)).find((c) => c.kind === "player");
  }
}

export const charactersRepository = new CharactersRepository();
