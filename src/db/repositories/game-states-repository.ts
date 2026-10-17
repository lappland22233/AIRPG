/**
 * 游戏状态头仓库（gameStates）：指向 lastEventSeq / 快照 / 回合数。
 */

import type { GameStateHead, WorldId } from "@/types/save";
import { BaseRepository } from "./base-repository";

export class GameStatesRepository extends BaseRepository<GameStateHead> {
  constructor() {
    super("gameStates");
  }

  /** 状态头 ID = worldId:timelineId */
  static headId(worldId: WorldId, timelineId: string): string {
    return `${worldId}:${timelineId}`;
  }

  async getHead(worldId: WorldId, timelineId: string): Promise<GameStateHead | undefined> {
    return this.get(GameStatesRepository.headId(worldId, timelineId));
  }

  async putHead(head: GameStateHead): Promise<void> {
    await this.put(head);
  }
}

export const gameStatesRepository = new GameStatesRepository();
