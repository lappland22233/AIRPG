/**
 * 任务仓库。
 */

import type { QuestState } from "@/types";
import { TimelineScopedRepository } from "./timeline-scoped-repository";

export class QuestsRepository extends TimelineScopedRepository<QuestState> {
  constructor() {
    super("quests");
  }
}

export const questsRepository = new QuestsRepository();
