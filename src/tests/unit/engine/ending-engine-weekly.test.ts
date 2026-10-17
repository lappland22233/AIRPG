/**
 * 结局加权引擎：first_match 与旧「取第一条满足」逐位一致的向后兼容不变量、
 * influence_weighted 的加权与同分 tie-break、全零分退化声明顺序、
 * questObjectivesCompleted / questCount / weeklyStreak 条件分支、currentEndingId 幂等。
 */

import { describe, expect, it } from "vitest";
import {
  ENDING_INFLUENCE_WEIGHTS,
  deriveEndingEvents,
  endingInfluenceScore,
} from "@/modules/engine/ending-engine";
import { evaluateCondition } from "@/modules/engine/quest-engine";
import { createEmptyState, type GameState } from "@/modules/engine/game-state";
import { MINUTES_PER_DAY } from "@/modules/engine/time-engine";
import { createDefaultWeeklyQuestRules } from "@/modules/world/world-schema";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { QuestStatus, QuestType, RuleCondition, WorldDefinition } from "@/types";

interface QuestFixture {
  id: string;
  type?: QuestType;
  status?: QuestStatus;
  weekIndex?: number;
  objectivesCompleted?: boolean[];
  endingInfluences?: string[];
  definitionId?: string;
  weeklyDefinition?: boolean;
}

/** 构造带任务的测试状态（任务数据直接注入 Map，属测试夹具而非被测行为） */
function stateWithQuests(world: WorldDefinition, fixtures: QuestFixture[]): GameState {
  const state = createEmptyState(world, "main");
  for (const f of fixtures) {
    const objectives = (f.objectivesCompleted ?? [true]).map((completed, i) => ({
      objectiveId: `o${i}`,
      description: `目标 ${i}`,
      type: "custom" as const,
      required: 1,
      current: completed ? 1 : 0,
      completed,
    }));
    const definitionId = f.definitionId ?? f.id;
    state.quests.set(f.id, {
      id: f.id,
      definitionId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      title: `任务 ${f.id}`,
      type: f.type ?? "main",
      status: f.status ?? "completed",
      stage: 0,
      objectives,
      createdAt: 0,
      updatedAt: 0,
      history: [],
      relatedCharacters: [],
      relatedLocations: [],
      repeatCount: 0,
      rewardsClaimed: false,
      ...(f.weekIndex !== undefined ? { weekIndex: f.weekIndex } : {}),
      ...(f.weeklyDefinition
        ? {
            weeklyDefinition: {
              id: definitionId,
              title: `任务 ${f.id}`,
              description: "",
              type: "weekly" as const,
              repeatable: false,
              prerequisites: [],
              stages: [],
              objectives: [],
              successConditions: [],
              failureConditions: [],
              rewards: {},
              relatedCharacters: [],
              relatedLocations: [],
              endingInfluences: f.endingInfluences ?? [],
            },
          }
        : {}),
    });
    // endingInfluences 只存在于定义上：静态任务挂 world.quests，周任务挂 weeklyDefinition
    if (f.endingInfluences && !f.weeklyDefinition) {
      state.world.quests.push({
        id: definitionId,
        title: `任务 ${f.id}`,
        description: "",
        type: f.type ?? "main",
        repeatable: false,
        prerequisites: [],
        stages: [],
        objectives: [],
        successConditions: [{ kind: "questObjectivesCompleted", questId: f.id }],
        failureConditions: [],
        rewards: {},
        relatedCharacters: [],
        relatedLocations: [],
        endingInfluences: f.endingInfluences,
      });
    }
  }
  return state;
}

function worldWithEndings(): WorldDefinition {
  const world = testWorld();
  world.endings = [
    { id: "ending-a", name: "结局甲", description: "", isGoodEnding: true },
    { id: "ending-b", name: "结局乙", description: "", isGoodEnding: false },
    { id: "ending-c", name: "结局丙", description: "", isGoodEnding: false },
  ];
  world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules() };
  return world;
}

/** 旧版「取第一条满足」算法（向后兼容 oracle） */
function legacyFirstMatch(state: GameState): string | undefined {
  const player = [...state.characters.values()].find((c) => c.kind === "player");
  for (const rule of state.world.ruleset.endingConditions) {
    if (rule.conditions.length === 0) continue;
    if (!rule.conditions.every((cond) => evaluateCondition(cond, state, player?.id))) continue;
    const ending = state.world.endings.find((e) => e.id === rule.endingId);
    if (ending) return ending.id;
  }
  return undefined;
}

const satisfied: RuleCondition = { kind: "questCount", questType: "any", status: "any", op: ">=", value: 0 };

describe("结局加权：向后兼容不变量", () => {
  it("无任何 endingInfluences 命中时（全零分）与旧「取第一条满足」逐位一致", () => {
    const world = worldWithEndings();
    world.ruleset.endingConditions = [
      { endingId: "ending-a", conditions: [satisfied] },
      { endingId: "ending-b", conditions: [satisfied] },
      { endingId: "ending-c", conditions: [satisfied] },
    ];
    // 无 endingInfluences 的任务（含已完成）不贡献分数
    const state = stateWithQuests(world, [
      { id: "q1", type: "main", status: "completed" },
      { id: "q2", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true },
      { id: "q3", type: "side", status: "active" },
    ]);
    expect(endingInfluenceScore(state, "ending-a")).toBe(0);
    expect(endingInfluenceScore(state, "ending-b")).toBe(0);

    const events = deriveEndingEvents(state);
    expect(events).toHaveLength(1);
    expect(events[0].payload.endingId).toBe(legacyFirstMatch(state));
    expect(events[0].payload.endingId).toBe("ending-a"); // 声明顺序最早
  });

  it("first_match 策略取声明顺序最早者（即使后者影响分更高）", () => {
    const world = worldWithEndings();
    world.ruleset.endingSelection = "first_match";
    world.ruleset.endingConditions = [
      { endingId: "ending-a", conditions: [satisfied] },
      { endingId: "ending-b", conditions: [satisfied] },
    ];
    const state = stateWithQuests(world, [
      { id: "q1", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true, endingInfluences: ["ending-b"] },
    ]);
    expect(deriveEndingEvents(state)[0].payload.endingId).toBe("ending-a");
    expect(deriveEndingEvents(state)[0].payload.endingId).toBe(legacyFirstMatch(state));
  });

  it("条件为空 / 无候选 / currentEndingId 已有值时均不触发", () => {
    const world = worldWithEndings();
    world.ruleset.endingConditions = [
      { endingId: "ending-a", conditions: [] },
      { endingId: "ending-b", conditions: [{ kind: "questCount", status: "completed", op: ">=", value: 99 }] },
      { endingId: "ending-不存在", conditions: [satisfied] },
    ];
    const state = stateWithQuests(world, []);
    expect(deriveEndingEvents(state)).toEqual([]);

    world.ruleset.endingConditions = [{ endingId: "ending-a", conditions: [satisfied] }];
    state.currentEndingId = "ending-c";
    expect(deriveEndingEvents(state)).toEqual([]);
  });
});

describe("结局加权：influence_weighted", () => {
  it("按任务类型权重加权（main 3 / side 2 / hidden 2 / weekly 1）", () => {
    expect(ENDING_INFLUENCE_WEIGHTS).toEqual({ main: 3, side: 2, hidden: 2, weekly: 1 });
  });

  it("影响分高者胜出（即使声明顺序在后）；同分取声明顺序最早者", () => {
    const world = worldWithEndings();
    world.ruleset.endingSelection = "influence_weighted";
    world.ruleset.endingConditions = [
      { endingId: "ending-a", conditions: [satisfied] },
      { endingId: "ending-b", conditions: [satisfied] },
    ];

    // ending-b 由 main 任务影响（3 分）> ending-a 由 weekly 影响（1 分）→ 选 b
    let state = stateWithQuests(world, [
      { id: "q-weekly", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true, endingInfluences: ["ending-a"] },
      { id: "q-main", type: "main", status: "completed", endingInfluences: ["ending-b"] },
    ]);
    expect(endingInfluenceScore(state, "ending-a")).toBe(1);
    expect(endingInfluenceScore(state, "ending-b")).toBe(3);
    expect(deriveEndingEvents(state)[0].payload.endingId).toBe("ending-b");

    // 同分（各 1 分）→ tie-break 取声明顺序最早者 ending-a
    state = stateWithQuests(world, [
      { id: "q1", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true, endingInfluences: ["ending-a"] },
      { id: "q2", type: "weekly", status: "completed", weekIndex: 1, weeklyDefinition: true, endingInfluences: ["ending-b"] },
    ]);
    expect(deriveEndingEvents(state)[0].payload.endingId).toBe("ending-a");
  });

  it("只统计已完成任务；未完成/失败/放弃的任务不贡献影响分", () => {
    const world = worldWithEndings();
    const state = stateWithQuests(world, [
      { id: "q1", type: "weekly", status: "active", weekIndex: 0, weeklyDefinition: true, endingInfluences: ["ending-a"] },
      { id: "q2", type: "weekly", status: "failed", weekIndex: 1, weeklyDefinition: true, endingInfluences: ["ending-a"] },
      { id: "q3", type: "weekly", status: "abandoned", weekIndex: 2, weeklyDefinition: true, endingInfluences: ["ending-a"] },
      { id: "q4", type: "weekly", status: "completed", weekIndex: 3, weeklyDefinition: true, endingInfluences: ["ending-a"] },
    ]);
    expect(endingInfluenceScore(state, "ending-a")).toBe(1);
    expect(endingInfluenceScore(state, "ending-b")).toBe(0);
  });
});

describe("结局条件：questObjectivesCompleted / questCount / weeklyStreak", () => {
  it("questObjectivesCompleted：空目标恒未完成，全部完成才满足", () => {
    const world = worldWithEndings();
    const state = stateWithQuests(world, [
      { id: "q-empty", objectivesCompleted: [] },
      { id: "q-partial", objectivesCompleted: [true, false] },
      { id: "q-done", objectivesCompleted: [true, true] },
    ]);
    const cond = (questId: string): RuleCondition => ({ kind: "questObjectivesCompleted", questId });
    expect(evaluateCondition(cond("q-empty"), state)).toBe(false);
    expect(evaluateCondition(cond("q-partial"), state)).toBe(false);
    expect(evaluateCondition(cond("q-done"), state)).toBe(true);
    expect(evaluateCondition(cond("q-不存在"), state)).toBe(false);
  });

  it("questCount：按类型/状态过滤计数后比较（缺省 any）", () => {
    const world = worldWithEndings();
    const state = stateWithQuests(world, [
      { id: "q1", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true },
      { id: "q2", type: "weekly", status: "active", weekIndex: 1, weeklyDefinition: true },
      { id: "q3", type: "main", status: "completed" },
      { id: "q4", type: "side", status: "failed" },
    ]);
    expect(evaluateCondition({ kind: "questCount", op: "==", value: 4 }, state)).toBe(true); // 缺省 any/any
    expect(evaluateCondition({ kind: "questCount", questType: "weekly", op: "==", value: 2 }, state)).toBe(true);
    expect(evaluateCondition({ kind: "questCount", status: "completed", op: "==", value: 2 }, state)).toBe(true);
    expect(evaluateCondition({ kind: "questCount", questType: "weekly", status: "completed", op: ">=", value: 1 }, state)).toBe(true);
    expect(evaluateCondition({ kind: "questCount", questType: "weekly", status: "completed", op: "<", value: 1 }, state)).toBe(false);
    expect(evaluateCondition({ kind: "questCount", questType: "hidden", status: "any", op: "==", value: 0 }, state)).toBe(true);
  });

  it("weeklyStreak：自当前周向前数连续完成周数", () => {
    const world = worldWithEndings();
    // 已完成周任务的周：0、1、3（第 2 周空缺）
    const state = stateWithQuests(world, [
      { id: "w0", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true },
      { id: "w1", type: "weekly", status: "completed", weekIndex: 1, weeklyDefinition: true },
      { id: "w3", type: "weekly", status: "completed", weekIndex: 3, weeklyDefinition: true },
      { id: "w4", type: "weekly", status: "active", weekIndex: 4, weeklyDefinition: true },
    ]);
    const streak = (value: number, op: ">=" | "<=" | ">" | "<" | "==" = "=="): RuleCondition => ({ kind: "weeklyStreak", op, value });

    state.worldTime = 1 * 7 * MINUTES_PER_DAY + 10; // 当前周 = 1 → 周 1、0 连续命中
    expect(evaluateCondition(streak(2), state)).toBe(true);
    expect(evaluateCondition(streak(3), state)).toBe(false);

    state.worldTime = 3 * 7 * MINUTES_PER_DAY + 10; // 当前周 = 3 → 仅命中 3（周 2 空缺）
    expect(evaluateCondition(streak(1), state)).toBe(true);
    expect(evaluateCondition(streak(2), state)).toBe(false);

    state.worldTime = 4 * 7 * MINUTES_PER_DAY + 10; // 当前周 = 4 未完成 → 连击中断
    expect(evaluateCondition(streak(0), state)).toBe(true);
    expect(evaluateCondition(streak(1), state)).toBe(false);

    state.worldTime = 3 * 7 * MINUTES_PER_DAY + 10;
    expect(evaluateCondition(streak(1, ">="), state)).toBe(true);
    expect(evaluateCondition(streak(0, ">"), state)).toBe(true);
    expect(evaluateCondition(streak(5, "<="), state)).toBe(true);
    expect(evaluateCondition(streak(1, "<"), state)).toBe(false);
  });

  it("周任务的默认成功条件 questObjectivesCompleted 由 questCount/结局链路可组合使用", () => {
    const world = worldWithEndings();
    world.ruleset.endingConditions = [
      { endingId: "ending-b", conditions: [{ kind: "questCount", questType: "weekly", status: "completed", op: ">=", value: 1 }] },
      { endingId: "ending-a", conditions: [satisfied] },
    ];
    const state = stateWithQuests(world, [
      { id: "w0", type: "weekly", status: "completed", weekIndex: 0, weeklyDefinition: true, endingInfluences: ["ending-b"] },
    ]);
    expect(deriveEndingEvents(state)[0].payload.endingId).toBe("ending-b");
  });
});
