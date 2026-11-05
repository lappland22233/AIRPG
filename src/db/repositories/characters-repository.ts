/**
 * 角色仓库。
 */

import type { CharacterState, WorldId } from "@/types";
import { TimelineScopedRepository } from "./timeline-scoped-repository";

export class CharactersRepository extends TimelineScopedRepository<CharacterState> {
  constructor() {
    super("characters");
  }

  async player(worldId: WorldId, timelineId: string): Promise<CharacterState | undefined> {
    return (await this.byTimeline(worldId, timelineId)).find((c) => c.kind === "player");
  }
}

export const charactersRepository = new CharactersRepository();
