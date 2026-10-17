/**
 * 周任务事件归约：WEEKLY_QUEST_ASSIGNED 构造 QuestState（active + 目标平铺 + 定义快照）、
 * WEEKLY_QUEST_EXPIRED 的 active → abandoned（不惩罚）、WEEKLY_QUESTS_ROLLED 的幂等标记，
 * 以及无新字段的老 QuestState 不受影响。
 */

import { describe, expect, it } from "vitest";
import {
  buildWeeklyQuests,
  deriveWeeklyEvents,
  expiresAtWorldTimeOf,
} from "@/modules/engine/weekly-quest-engine";
import {
  applyEvent,
  applyEvents,
  cloneGameState,
  createEmptyState,
  deserializeState,
  serializeState,
  type GameState,
} from "@/modules/engine/game-state";
import { instantiateQuests, objectivesOf } from "@/modules/engine/quest-engine";
import { MINUTES_PER_DAY } from "@/modules/engine/time-engine";
import { createDefaultWeeklyQuestRules } from "@/modules/world/world-schema";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import { uuid } from "@/db/uuid";
import type { GameEvent, ProposedEvent, QuestDefinition, QuestState, WeeklyQuestTemplate, WorldDefinition } from "@/types";

function asGameEvent(state: GameState, proposed: ProposedEvent, index = 0): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-test",
    seq: index + 1,
    type: proposed.type,
    actorId: proposed.actorId,
    targetIds: proposed.targetIds ?? [],
    payload: proposed.payload,
    occurredAt: state.worldTime,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: proposed.importance,
  };
}

function applyProposed(state: GameState, proposed: ProposedEvent[]): GameEvent[] {
  const events = proposed.map((p, i) => asGameEvent(state, p, i));
  applyEvents(state, events);
  return events;
}

function weeklyWorld(): WorldDefinition {
  const world = testWorld();
  world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules() };
  return world;
}

/** 带阶段 + 任务级目标的模板（验证目标平铺） */
function stagedTemplate(id: string): WeeklyQuestTemplate {
  return {
    id,
    title: `模板 ${id}`,
    description: "带阶段的周任务模板",
    objectives: [{ objectiveId: "obj-top", description: "任务级目标", type: "custom", required: 1 }],
    stages: [
      {
        stageIndex: 0,
        title: "阶段一",
        description: "阶段一描述",
        objectives: [{ objectiveId: "obj-stage", description: "阶段目标", type: "talk", targetId: "npc-1", required: 1 }],
      },
    ],
    rewards: { experience: 10 },
  };
}

describe("周任务归约：WEEKLY_QUEST_ASSIGNED", () => {
  it("构造 QuestState：生成即 active、目标平铺、定义快照保留、history 记录自动接取", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [stagedTemplate("t1")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 1 };
    const state = createEmptyState(world, "main");

    const [def] = buildWeeklyQuests(world, 0);
    const event = asGameEvent(state, {
      type: "WEEKLY_QUEST_ASSIGNED",
      payload: { questId: def.id, weekIndex: 0, expiresAtWorldTime: expiresAtWorldTimeOf(world, 0), definition: def },
      reason: "周任务自动接取",
      importance: "A",
    });
    applyEvent(state, event);

    const quest = state.quests.get(def.id)!;
    expect(quest.status).toBe("active"); // 生成即 active
    expect(quest.type).toBe("weekly");
    expect(quest.definitionId).toBe(def.id);
    expect(quest.stage).toBe(0);
    expect(quest.weekIndex).toBe(0);
    expect(quest.expiresAtWorldTime).toBe(expiresAtWorldTimeOf(world, 0));
    expect(quest.weeklyDefinition).toEqual(def);
    expect(quest.repeatCount).toBe(0);
    expect(quest.rewardsClaimed).toBe(false);
    expect(quest.createdAt).toBe(state.worldTime);
    expect(quest.updatedAt).toBe(state.worldTime);

    // 目标平铺 = 阶段目标 + 任务级目标（去重）
    expect(quest.objectives.map((o) => o.objectiveId)).toEqual(["obj-stage", "obj-top"]);
    expect(quest.objectives.map((o) => o.current)).toEqual([0, 0]);
    expect(quest.objectives.map((o) => o.completed)).toEqual([false, false]);
    expect(quest.objectives[0].targetId).toBe("npc-1");

    // history：null → active + 固定注记
    expect(quest.history).toHaveLength(1);
    expect(quest.history[0]).toMatchObject({ from: null, to: "active", note: "周任务自动接取", eventId: event.id });
    // 事件载荷中的定义快照 = objectivesOf 的来源（不依赖 world.quests）
    expect(objectivesOf(quest.weeklyDefinition!).map((o) => o.objectiveId)).toEqual(["obj-stage", "obj-top"]);
  });
});

describe("周任务归约：WEEKLY_QUEST_EXPIRED", () => {
  it("active → abandoned（合法终态）+ 固定注记，不产生其它事件", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [stagedTemplate("t1"), stagedTemplate("t2")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 2 };
    const state = createEmptyState(world, "main");
    applyProposed(state, deriveWeeklyEvents(state));

    // 跨一周后刷新派生
    state.worldTime = 8 * MINUTES_PER_DAY;
    const derived = deriveWeeklyEvents(state);
    const expiredEvents = derived.filter((e) => e.type === "WEEKLY_QUEST_EXPIRED");
    expect(expiredEvents).toHaveLength(2);
    // 不产生任何惩罚事件
    expect(derived.some((e) => e.type === "QUEST_FAILED")).toBe(false);
    expect(derived.some((e) => e.type === "QUEST_ABANDONED")).toBe(false);

    const before = [...state.quests.values()].map((q) => q.status);
    expect(before).toEqual(["active", "active"]);
    applyProposed(state, derived);

    for (const quest of state.quests.values()) {
      if (quest.weekIndex !== 0) continue;
      expect(quest.status).toBe("abandoned");
      const last = quest.history[quest.history.length - 1];
      expect(last).toMatchObject({
        from: "active",
        to: "abandoned",
        note: "weekly_expired｜周任务到期作废（不惩罚）",
      });
    }
  });

  it("completed 的周任务不作废，也不会被 EXPIRED 事件误伤（状态机校验拦截）", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [stagedTemplate("t1")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 1 };
    const state = createEmptyState(world, "main");
    applyProposed(state, deriveWeeklyEvents(state));
    const questId = [...state.quests.keys()][0];
    applyProposed(state, [{ type: "QUEST_COMPLETED", payload: { questId }, reason: "测试完成", importance: "S" }]);

    // completed 不在作废名单中
    state.worldTime = 8 * MINUTES_PER_DAY;
    const expiredIds = deriveWeeklyEvents(state)
      .filter((e) => e.type === "WEEKLY_QUEST_EXPIRED")
      .map((e) => e.payload.questId);
    expect(expiredIds).not.toContain(questId);

    // 就算手工对 completed 任务施加 EXPIRED，也因状态机校验被拒绝
    expect(() =>
      applyEvent(
        state,
        asGameEvent(state, {
          type: "WEEKLY_QUEST_EXPIRED",
          payload: { questId, weekIndex: 0, reason: "expired" },
          reason: "测试",
          importance: "B",
        }),
      ),
    ).toThrow(/不允许作废/);
    expect(state.quests.get(questId)!.status).toBe("completed");
  });
});

describe("周任务归约：WEEKLY_QUESTS_ROLLED 与老存档兼容", () => {
  it("WEEKLY_QUESTS_ROLLED 归约为 weeklyWeekIndex 幂等标记", () => {
    const world = weeklyWorld();
    const state = createEmptyState(world, "main");
    expect(state.weeklyWeekIndex).toBeUndefined();
    applyEvent(
      state,
      asGameEvent(state, {
        type: "WEEKLY_QUESTS_ROLLED",
        payload: { weekIndex: 5, fromWeekIndex: 3, expiresAtWorldTime: 123, questIds: [], expiredIds: [] },
        reason: "测试",
        importance: "A",
      }),
    );
    expect(state.weeklyWeekIndex).toBe(5);
  });

  it("无新字段的老 QuestState 不受影响（序列化/克隆/派生均不改动它）", () => {
    const world = weeklyWorld();
    // 老世界任务：QuestState 无 weekIndex/expiresAtWorldTime/weeklyDefinition
    const state = createEmptyState(world, "main");
    instantiateQuests(state);
    const legacy = state.quests.get(world.quests[0].id)!;
    expect(legacy.weekIndex).toBeUndefined();
    expect(legacy.expiresAtWorldTime).toBeUndefined();
    expect(legacy.weeklyDefinition).toBeUndefined();
    const legacyBefore = JSON.parse(JSON.stringify(legacy)) as QuestState;

    // 周任务刷新不影响老任务
    applyProposed(state, deriveWeeklyEvents(state));
    expect(state.quests.get(legacy.id)).toEqual(legacyBefore);

    // serialize / clone / deserialize 往返不丢字段、不添字段
    const serialized = serializeState(state);
    expect(serialized.weeklyWeekIndex).toBe(0);
    const restored = deserializeState(serialized, world, state.timelineId);
    expect(restored.quests.get(legacy.id)).toEqual(legacyBefore);
    expect(cloneGameState(state).quests.get(legacy.id)).toEqual(legacyBefore);

    // 老存档（SerializedGameState 无 weeklyWeekIndex）也能反序列化并继续派生
    const oldSave = serializeState(state);
    delete (oldSave as { weeklyWeekIndex?: number }).weeklyWeekIndex;
    const fromOldSave = deserializeState(oldSave, world, state.timelineId);
    expect(fromOldSave.weeklyWeekIndex).toBeUndefined();
    expect(fromOldSave.quests.get(legacy.id)).toEqual(legacyBefore);
  });
});
