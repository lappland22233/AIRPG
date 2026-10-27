import { describe, expect, it } from "vitest";
import type { GameEvent, ProposedEvent } from "@/types";
import { applyEvents, createEmptyState, deserializeState, serializeState } from "@/modules/engine/game-state";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import { ensureBuiltinConditions } from "@/modules/engine/builtin-conditions";
import { deriveQuestEvents, instantiateQuests } from "@/modules/engine/quest-engine";
import { annotateQuestAcceptance, backfillQuestDeadlines, buildExpiredQuestEvents } from "@/modules/engine/quest-deadline";
import { formatQuestDeadline } from "@/modules/guidance/quest-deadline";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";

function fixture() {
  const world = buildGrayHarborWorld();
  const definition = world.quests.find((quest) => quest.type === "main")!;
  definition.timeoutTurns = 3;
  const state = createEmptyState(world, "deadline-timeline");
  instantiateQuests(state);
  const player = createPlayerCharacter(world, { name: "时限测试者" });
  state.characters.set(player.id, player);
  const quest = state.quests.get(definition.id)!;
  return { world, state, quest, definition };
}

function event(
  type: string,
  payload: Record<string, unknown>,
  seq: number,
  action = `action-${seq}`,
  timelineId = "deadline-timeline",
): GameEvent {
  return {
    id: `event-${seq}`, timelineId, turnId: `turn-${seq}`, seq, type, payload,
    targetIds: [], sourceActionId: action, occurredAt: 0, rulesetVersion: 1, importance: "A",
  };
}

function applyProposed(state: ReturnType<typeof fixture>["state"], proposed: ProposedEvent[]) {
  applyEvents(state, proposed.map((proposal, index) => ({
    ...event(proposal.type, proposal.payload, index + 1),
    actorId: proposal.actorId, targetIds: proposal.targetIds ?? [], importance: proposal.importance,
  })));
}

describe("任务精确时限", () => {
  it("从接受后的计数冻结额度，覆盖调用方计时字段且不修改提议", () => {
    const { state, quest, definition } = fixture();
    const proposed: ProposedEvent[] = [{
      type: "QUEST_ACCEPTED", payload: { questId: quest.id, acceptedAtTurn: 0, expiresAtTurn: 999 },
      reason: "接受", importance: "A",
    }];
    const annotated = annotateQuestAcceptance(state, proposed, 20);
    expect(annotated[0].payload).toEqual({ questId: quest.id, acceptedAtTurn: 20, expiresAtTurn: 23 });
    expect(proposed[0].payload.expiresAtTurn).toBe(999);
    definition.timeoutTurns = 100;
    expect(annotated[0].payload.expiresAtTurn).toBe(23);
    expect(annotateQuestAcceptance(state, proposed, 30)[0].payload.expiresAtTurn).toBe(130);
  });

  it("无限期与周任务不生成探索行动截止点", () => {
    const { state, quest, definition } = fixture();
    delete definition.timeoutTurns;
    const accept: ProposedEvent = { type: "QUEST_ACCEPTED", payload: { questId: quest.id }, reason: "接受", importance: "A" };
    expect(annotateQuestAcceptance(state, [accept], 10)[0].payload).toEqual({ questId: quest.id, acceptedAtTurn: 10 });
    quest.type = "weekly";
    expect(annotateQuestAcceptance(state, [accept], 10)[0].payload).toEqual({ questId: quest.id });
  });

  it("每个任务独立从接受点计算，不在全局时限倍数提前失败", () => {
    const { state, quest } = fixture();
    Object.assign(quest, { status: "active", acceptedAtTurn: 20, expiresAtTurn: 23 });
    state.turnCount = 21; // 旧的全局 3 回合取模会在这里错误失败。
    expect(buildExpiredQuestEvents(state)).toEqual([]);
    state.turnCount = 22;
    expect(buildExpiredQuestEvents(state)).toEqual([]);
    state.turnCount = 23;
    const failures = buildExpiredQuestEvents(state);
    expect(failures).toHaveLength(1);
    expect(failures[0].payload).toEqual({ questId: quest.id, reason: "超过时限" });
    expect(quest.status).toBe("active"); // 构造事件不改变权威状态。
    applyProposed(state, failures);
    expect(buildExpiredQuestEvents(state)).toEqual([]);
  });

  it("最后一次行动的 AI 后续目标进度仍能完成任务，内置超时条件不抢先判负", () => {
    ensureBuiltinConditions();
    const { state, quest } = fixture();
    Object.assign(quest, { status: "active", acceptedAtTurn: 20, expiresAtTurn: 23 });
    state.turnCount = 23;
    expect(deriveQuestEvents(state, []).some((proposal) => proposal.type === "QUEST_FAILED")).toBe(false);
    applyEvents(state, [event("QUEST_OBJECTIVE_PROGRESS", { questId: quest.id, objectiveId: "find-missing", current: 1 }, 1, "ai-prop-last")]);
    const completion = deriveQuestEvents(state, []);
    expect(completion.some((proposal) => proposal.type === "QUEST_COMPLETED" && proposal.payload.questId === quest.id)).toBe(true);
    expect(completion.some((proposal) => proposal.type === "QUEST_FAILED")).toBe(false);
    applyProposed(state, completion);
    expect(buildExpiredQuestEvents(state)).toEqual([]);
  });

  it("周任务和已结束任务不被普通任务时限结算", () => {
    const { state, quest } = fixture();
    Object.assign(quest, { status: "active", type: "weekly", acceptedAtTurn: 1, expiresAtTurn: 2 });
    state.turnCount = 100;
    expect(buildExpiredQuestEvents(state)).toEqual([]);
    quest.type = "main";
    quest.status = "completed";
    expect(buildExpiredQuestEvents(state)).toEqual([]);
  });
});

describe("旧任务期限回补与展示", () => {
  it("按最新接受事件回补，系统批次不占额度，且不改输入日志或状态", () => {
    const { state, quest } = fixture();
    quest.status = "active";
    state.turnCount = 100;
    const events = [
      event("CHARACTER_SPAWNED", {}, 1, "spawn-character"),
      event("WORLD_TIME_ADVANCED", {}, 2, "first-move"),
      event("QUEST_ACCEPTED", { questId: quest.id }, 3, "first-accept"),
      event("QUEST_STAGE_CHANGED", {}, 4, "first-accept"),
      event("QUEST_COMPLETED", {}, 5, "ai-prop-first"),
      event("WORLD_TIME_ADVANCED", {}, 6, "rest"),
      event("QUEST_ACCEPTED", { questId: quest.id }, 7, "second-accept"),
      event("WORLD_TIME_ADVANCED", {}, 8, "npc-agency-first"),
      event("COMBAT_ACTION_TAKEN", {}, 9, "combat-first"),
      event("QUEST_ACCEPTED", { questId: quest.id }, 10, "foreign-accept", "other-timeline"),
    ].reverse();
    const original = JSON.stringify(events);
    const hydrated = backfillQuestDeadlines(state, events);
    expect(hydrated.quests.get(quest.id)).toMatchObject({ acceptedAtTurn: 4, expiresAtTurn: 7 });
    expect(quest.acceptedAtTurn).toBeUndefined();
    expect(JSON.stringify(events)).toBe(original);
    expect(backfillQuestDeadlines(hydrated, events)).toBe(hydrated);
  });

  it("AI 接受任务锚定当前玩家计数，不增加一次接受回合", () => {
    const { state, quest } = fixture();
    quest.status = "active";
    const hydrated = backfillQuestDeadlines(state, [
      event("WORLD_TIME_ADVANCED", {}, 1, "move"),
      event("QUEST_ACCEPTED", { questId: quest.id }, 2, "ai-prop-accept"),
    ]);
    expect(hydrated.quests.get(quest.id)).toMatchObject({ acceptedAtTurn: 1, expiresAtTurn: 4 });
  });

  it("接受事件已有冻结期限时不采用后来修改的任务时限", () => {
    const { state, quest, definition } = fixture();
    quest.status = "active";
    definition.timeoutTurns = 100;
    const hydrated = backfillQuestDeadlines(state, [
      event("QUEST_ACCEPTED", { questId: quest.id, acceptedAtTurn: 10, expiresAtTurn: 13 }, 1),
    ]);
    expect(hydrated.quests.get(quest.id)).toMatchObject({ acceptedAtTurn: 10, expiresAtTurn: 13 });
  });

  it("接受时无限期的任务不会因后来定义添加时限而开始倒计时", () => {
    const { state, quest } = fixture();
    quest.status = "active";
    const hydrated = backfillQuestDeadlines(state, [
      event("QUEST_ACCEPTED", { questId: quest.id, acceptedAtTurn: 10 }, 1),
    ]);
    expect(hydrated.quests.get(quest.id)?.expiresAtTurn).toBeUndefined();
  });

  it("没有接受记录的旧任务不猜测时限，并明确显示原因", () => {
    const { state, quest, definition } = fixture();
    quest.status = "active";
    state.turnCount = 1000;
    expect(backfillQuestDeadlines(state, [])).toBe(state);
    expect(buildExpiredQuestEvents(state)).toEqual([]);
    expect(formatQuestDeadline(quest, definition, state.turnCount)).toBe("旧任务缺少接受记录，未启用时限");
  });

  it("新旧快照均可恢复；显示剩余额度与最后行动后的结算边界", () => {
    const { state, quest, definition, world } = fixture();
    Object.assign(quest, { status: "active", acceptedAtTurn: 10, expiresAtTurn: 13 });
    const serialized = serializeState(state);
    const restored = deserializeState(serialized, world, state.timelineId).quests.get(quest.id)!;
    expect(restored).toMatchObject({ acceptedAtTurn: 10, expiresAtTurn: 13 });
    expect(formatQuestDeadline(restored, definition, 10)).toBe("剩余 3 次探索行动");
    expect(formatQuestDeadline(restored, definition, 13)).toBe("期限已到，将在下次探索行动前结算");
    delete serialized.quests.find((entry) => entry.id === quest.id)!.acceptedAtTurn;
    delete serialized.quests.find((entry) => entry.id === quest.id)!.expiresAtTurn;
    const oldState = deserializeState(serialized, world, state.timelineId);
    const hydrated = backfillQuestDeadlines(oldState, [event("QUEST_ACCEPTED", { questId: quest.id }, 1)]);
    expect(hydrated.quests.get(quest.id)).toMatchObject({ acceptedAtTurn: 1, expiresAtTurn: 4 });
  });
});
