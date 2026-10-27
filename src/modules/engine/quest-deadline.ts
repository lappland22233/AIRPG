/** 普通任务的探索行动时限；到期只由下一次玩家行动前的运行时边界结算。 */
import type { GameEvent, ProposedEvent, QuestState } from "@/types";
import type { GameState } from "./game-state";
import { countPlayerTurns } from "./turn-count";

export const QUEST_TIMEOUT_REASON = "超过时限";

function validTurn(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function timeoutOf(state: GameState, quest: QuestState): number | undefined {
  if (quest.type === "weekly") return undefined;
  const value = state.world.quests.find((definition) => definition.id === quest.definitionId)?.timeoutTurns;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** 冻结接受点和时限。宿主写入自己的计数，忽略 AI 或调用方自行提供的计时字段。 */
export function annotateQuestAcceptance(
  state: GameState,
  proposed: ProposedEvent[],
  acceptedAtTurn: number,
): ProposedEvent[] {
  if (!validTurn(acceptedAtTurn)) throw new Error("任务接受回合必须是非负整数");
  return proposed.map((event) => {
    if (event.type !== "QUEST_ACCEPTED") return event;
    const quest = state.quests.get(String(event.payload.questId));
    const { acceptedAtTurn: _accepted, expiresAtTurn: _expires, restarted: _restarted, ...payload } = event.payload;
    if (!quest) return { ...event, payload };
    const repeatable = (quest.weeklyDefinition ?? state.world.quests.find((def) => def.id === quest.definitionId))?.repeatable === true;
    if (quest.type === "weekly") {
      return { ...event, payload: { ...payload, ...(quest.status === "completed" ? { restarted: repeatable } : {}) } };
    }
    const timeout = timeoutOf(state, quest);
    const expiresAtTurn = timeout === undefined ? undefined : acceptedAtTurn + timeout;
    if (expiresAtTurn !== undefined && !Number.isSafeInteger(expiresAtTurn)) {
      throw new Error("任务时限超出可表示的回合范围");
    }
    return {
      ...event,
      payload: {
        ...payload,
        acceptedAtTurn,
        ...(expiresAtTurn === undefined ? {} : { expiresAtTurn }),
        ...(quest.status === "completed" && repeatable
          ? { restarted: true } : {}),
      },
    };
  });
}

/**
 * 为旧存档回补最近一次接受的计时信息，不改旧日志、快照或输入状态。
 * 全量回放不会逐行动推进 state.turnCount，因此按来源行动复用统一计数规则。
 * 无接受事件的旧任务不猜测起点，由展示层说明没有启用时限。
 */
export function backfillQuestDeadlines(state: GameState, events: GameEvent[], alignToLog = false): GameState {
  const ordered = events.filter((event) => event.timelineId === state.timelineId).sort((a, b) => a.seq - b.seq);
  const byAction = new Map<string, GameEvent[]>();
  for (const event of ordered) {
    const group = byAction.get(event.sourceActionId) ?? [];
    group.push(event);
    byAction.set(event.sourceActionId, group);
  }
  const seen = new Set<string>();
  const acceptances = new Map<string, { event: GameEvent; turn: number }>();
  let turn = 0;
  for (const event of ordered) {
    if (!seen.has(event.sourceActionId)) {
      seen.add(event.sourceActionId);
      turn += countPlayerTurns(byAction.get(event.sourceActionId)!);
    }
    if (event.type === "QUEST_ACCEPTED") {
      acceptances.set(String(event.payload.questId), { event, turn });
    }
  }

  let quests: GameState["quests"] | undefined;
  for (const quest of state.quests.values()) {
    if (quest.status !== "active" || quest.type === "weekly") continue;
    const acceptance = acceptances.get(quest.id);
    if (!acceptance) continue;
    const explicitAcceptance = validTurn(acceptance.event.payload.acceptedAtTurn);
    const recordedStart = acceptance.event.payload.acceptedAtTurn;
    const explicitExpiry = acceptance.event.payload.expiresAtTurn;
    // 重建与分支使用相同的日志计数口径；保留接受时冻结的期限长度。
    let timeout: number | undefined;
    if (explicitAcceptance) {
      timeout = validTurn(explicitExpiry) && explicitExpiry >= (recordedStart as number)
        ? explicitExpiry - (recordedStart as number) : undefined;
    } else if (validTurn(quest.acceptedAtTurn) && validTurn(quest.expiresAtTurn) && quest.expiresAtTurn >= quest.acceptedAtTurn) {
      timeout = quest.expiresAtTurn - quest.acceptedAtTurn;
    } else {
      timeout = timeoutOf(state, quest);
    }
    const acceptedAtTurn = explicitAcceptance && !alignToLog ? recordedStart as number : acceptance.turn;
    const expiresAtTurn = timeout === undefined ? undefined : acceptedAtTurn + timeout;
    if (quest.acceptedAtTurn === acceptedAtTurn && quest.expiresAtTurn === expiresAtTurn) continue;
    const { expiresAtTurn: _previousExpiry, ...existing } = quest;
    quests ??= new Map(state.quests);
    quests.set(quest.id, {
      ...existing,
      acceptedAtTurn,
      ...(validTurn(expiresAtTurn) ? { expiresAtTurn } : {}),
    });
  }
  return quests ? { ...state, quests } : state;
}

/** 仅供运行时在下一次探索行动前调用；AI 后续批次和时间推进不得调用。 */
export function buildExpiredQuestEvents(state: GameState): ProposedEvent[] {
  return [...state.quests.values()].flatMap((quest) => {
    if (quest.status !== "active" || quest.type === "weekly" ||
      !validTurn(quest.acceptedAtTurn) || !validTurn(quest.expiresAtTurn) ||
      quest.expiresAtTurn < quest.acceptedAtTurn || state.turnCount < quest.expiresAtTurn) return [];
    return [{
      type: "QUEST_FAILED",
      payload: { questId: quest.id, reason: QUEST_TIMEOUT_REASON },
      reason: "任务超过探索行动时限",
      importance: "S" as const,
    }];
  });
}
