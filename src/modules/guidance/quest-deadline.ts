import type { QuestState } from "@/types/quests";
import type { QuestDefinition } from "@/types/world";

/** 任务日志与当前目标共用的时限说明；不把派生计数写回权威状态。 */
export function formatQuestDeadline(
  quest: QuestState,
  definition: QuestDefinition | undefined,
  turnCount: number,
): string {
  if (quest.type === "weekly" || quest.status !== "active") return "";
  if (Number.isSafeInteger(quest.expiresAtTurn) && (quest.expiresAtTurn ?? -1) >= 0) {
    const remaining = Math.max(0, quest.expiresAtTurn! - turnCount);
    return remaining > 0
      ? `剩余 ${remaining} 次探索行动`
      : "期限已到，将在下次探索行动前结算";
  }
  if (quest.acceptedAtTurn === undefined && (definition?.timeoutTurns ?? 0) > 0) {
    return "旧任务缺少接受记录，未启用时限";
  }
  return "";
}
