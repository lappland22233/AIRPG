/**
 * 任务仓库。
 */

import type { QuestState, WorldId } from "@/types";
import { BaseRepository } from "./base-repository";

export class QuestsRepository extends BaseRepository<QuestState> {
  constructor() {
    super("quests");
  }

  async byTimeline(worldId: WorldId, timelineId: string): Promise<QuestState[]> {
    const all = await this.byIndex("worldId", worldId);
    return all.filter((q) => q.timelineId === timelineId);
  }
}

export const questsRepository = new QuestsRepository();
