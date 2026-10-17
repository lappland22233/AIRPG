/**
 * 目标指示推导层（modules/guidance/goal-guidance）单元测试。
 *
 * 覆盖：任务优先级（主线 > 周任务 > 支线）、hidden 永不进入指引、当前阶段目标与扁平表对齐、
 * 阶段全完成回退 / 收尾 wrap_up / 无任务与有可接任务的 explore / 结局终态、摘要 20 字截断、
 * actionableHere 与目标地点/角色解析、任务展示排序、周任务定义快照，以及教程完成判定的全部分支。
 * 全部为纯函数直测（构造内存对象，不启动 GameRuntime）。
 */

import { describe, expect, it } from "vitest";
import {
  deriveCurrentGoal,
  formatGoalSummary,
  matchTutorialCompletion,
  questDefinitionOf,
  questStageObjectives,
  sortQuestsForDisplay,
} from "@/modules/guidance/goal-guidance";
import type { GoalGuidanceInput } from "@/modules/guidance/goal-guidance";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import type {
  CharacterState,
  GameEvent,
  GuidanceGoal,
  ObjectiveProgress,
  QuestDefinition,
  QuestState,
  QuestStatus,
  QuestType,
  WorldDefinition,
} from "@/types";

/** 造目标进度（缺省：custom 类、0/1 未完成） */
function makeObjective(overrides: Partial<ObjectiveProgress> & { objectiveId: string }): ObjectiveProgress {
  return {
    description: "",
    type: "custom",
    required: 1,
    current: 0,
    completed: false,
    ...overrides,
  };
}

/** 造任务状态（缺省：空目标表、未关联人物/地点） */
function makeQuest(
  overrides: Partial<QuestState> & { id: string; title: string; type: QuestType; status: QuestStatus },
): QuestState {
  return {
    definitionId: overrides.definitionId ?? overrides.id,
    worldId: "world-1",
    timelineId: "main",
    stage: 0,
    objectives: [],
    createdAt: 0,
    updatedAt: 0,
    history: [],
    relatedCharacters: [],
    relatedLocations: [],
    repeatCount: 0,
    rewardsClaimed: false,
    ...overrides,
  };
}

/** 造任务定义（缺省：无阶段、无目标） */
function makeQuestDef(
  overrides: Partial<QuestDefinition> & { id: string; title: string; type: QuestDefinition["type"] },
): QuestDefinition {
  return {
    description: "",
    repeatable: false,
    prerequisites: [],
    stages: [],
    objectives: [],
    successConditions: [],
    failureConditions: [],
    rewards: {},
    relatedCharacters: [],
    relatedLocations: [],
    ...overrides,
  };
}

/** 造角色（缺省：满血满体力的 NPC） */
function makeChar(overrides: Partial<CharacterState> & { id: string; name: string }): CharacterState {
  return {
    worldId: "world-1",
    timelineId: "main",
    kind: "npc",
    description: "",
    level: 1,
    experience: 0,
    baseAttributes: {},
    equipmentBonuses: {},
    temporaryBonuses: {},
    finalAttributes: {},
    hp: 100,
    maxHp: 100,
    mp: 50,
    maxMp: 50,
    stamina: 100,
    maxStamina: 100,
    skills: [],
    equipment: {},
    inventory: [],
    statusEffects: [],
    currencies: {},
    factionReputations: {},
    relationships: {},
    knowledge: [],
    locationId: "loc-1",
    actionState: "idle",
    alive: true,
    updatedAt: 0,
    ...overrides,
  };
}

/** 造已提交事件（缺省：空 payload、无 targetIds） */
function makeEvent(overrides: Partial<GameEvent> & { type: string }): GameEvent {
  return {
    id: `evt-${overrides.type}`,
    timelineId: "main",
    turnId: "turn-1",
    seq: 1,
    targetIds: [],
    payload: {},
    occurredAt: 0,
    sourceActionId: "act-1",
    rulesetVersion: 1,
    importance: "B",
    ...overrides,
  };
}

/** 造 GuidanceGoal（仅 formatGoalSummary 用到，字段按需覆盖） */
function makeGoal(overrides: Partial<GuidanceGoal> & { kind: GuidanceGoal["kind"]; summary: string }): GuidanceGoal {
  return {
    questId: null,
    questTitle: "",
    questType: null,
    stageIndex: 0,
    stageTitle: "",
    objective: null,
    detail: "",
    targetLocationId: null,
    targetCharacterId: null,
    progress: 0,
    actionableHere: false,
    ...overrides,
  };
}

/** 造目标推导输入（缺省：灰鸦港世界 + 满状态玩家） */
function makeInput(overrides: Partial<GoalGuidanceInput> = {}): GoalGuidanceInput {
  return {
    world: buildGrayHarborWorld(),
    quests: [],
    player: makeChar({ id: "player-1", name: "旅者", kind: "player" }),
    npcsHere: [],
    reachableLocationIds: [],
    endingId: null,
    characters: [],
    locations: [],
    ...overrides,
  };
}

function locationNamed(world: WorldDefinition, name: string) {
  return world.locations.find((l) => l.name === name)!;
}

describe("目标推导 deriveCurrentGoal", () => {
  it("主线优先于周任务与支线，同类取最近更新", () => {
    const quests = [
      makeQuest({
        id: "q-side",
        title: "支线",
        type: "side",
        status: "active",
        updatedAt: 300,
        objectives: [makeObjective({ objectiveId: "o-side" })],
      }),
      makeQuest({
        id: "q-weekly",
        title: "周任务",
        type: "weekly",
        status: "active",
        updatedAt: 200,
        objectives: [makeObjective({ objectiveId: "o-weekly" })],
      }),
      makeQuest({
        id: "q-main-old",
        title: "主线甲",
        type: "main",
        status: "active",
        updatedAt: 50,
        objectives: [makeObjective({ objectiveId: "o-main-old" })],
      }),
      makeQuest({
        id: "q-main-new",
        title: "主线乙",
        type: "main",
        status: "active",
        updatedAt: 100,
        objectives: [makeObjective({ objectiveId: "o-main-new" })],
      }),
    ];
    const goal = deriveCurrentGoal(makeInput({ quests }));
    expect(goal.kind).toBe("objective");
    // 类型权重压过更新时间：两条主线之间才比 updatedAt
    expect(goal.questId).toBe("q-main-new");
    expect(goal.questType).toBe("main");
    expect(goal.objective?.objectiveId).toBe("o-main-new");
  });

  it("hidden 任务永不进入指引", () => {
    const world = buildGrayHarborWorld();
    const hiddenActive = makeQuest({
      id: "q-hidden",
      title: "暗线",
      type: "hidden",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o-h" })],
    });
    // 1) 只有活跃 hidden → 落到自由探索
    expect(deriveCurrentGoal(makeInput({ world, quests: [hiddenActive] })).summary).toBe("自由探索");
    // 2) 活跃 hidden + 活跃支线 → 取支线
    const side = makeQuest({
      id: "q-side",
      title: "明线",
      type: "side",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o-s" })],
    });
    expect(deriveCurrentGoal(makeInput({ world, quests: [hiddenActive, side] })).questId).toBe("q-side");
    // 3) 可接任务里的 hidden 也不出现在探索提示
    const hiddenAvailable = makeQuest({ id: "q-ha", title: "暗线委托", type: "hidden", status: "available" });
    const sideAvailable = makeQuest({ id: "q-sa", title: "明线委托", type: "side", status: "available" });
    const goal = deriveCurrentGoal(makeInput({ world, quests: [hiddenAvailable, sideAvailable] }));
    expect(goal.summary).toBe("寻找新任务");
    expect(goal.detail).toContain("明线委托");
    expect(goal.detail).not.toContain("暗线委托");
  });

  it("焦点目标取当前阶段第一个未完成项（扁平表按阶段定义对齐）", () => {
    const world = buildGrayHarborWorld();
    world.quests.push(
      makeQuestDef({
        id: "q-stage",
        title: "灯下黑",
        type: "main",
        stages: [
          {
            stageIndex: 0,
            title: "第一阶段",
            description: "",
            // 阶段定义顺序：b 在前
            objectives: [
              { objectiveId: "b", description: "第二步", type: "custom", required: 1 },
              { objectiveId: "a", description: "第一步", type: "custom", required: 1 },
            ],
          },
        ],
      }),
    );
    const quest = makeQuest({
      id: "q-stage",
      title: "灯下黑",
      type: "main",
      status: "active",
      stage: 0,
      objectives: [
        makeObjective({ objectiveId: "a", description: "第一步", completed: true, current: 1 }),
        makeObjective({ objectiveId: "b", description: "第二步" }),
        makeObjective({ objectiveId: "z", description: "表外干扰项" }),
      ],
    });
    const goal = deriveCurrentGoal(makeInput({ world, quests: [quest] }));
    expect(goal.kind).toBe("objective");
    expect(goal.objective?.objectiveId).toBe("b");
    expect(goal.stageTitle).toBe("第一阶段");
    expect(goal.detail).toBe("第一阶段：第二步 (0/1)");
    // 进度按阶段口径：a 完成、b 未完成（表外 z 不计入）
    expect(goal.progress).toBeCloseTo(0.5);
  });

  it("阶段内全完成时回退到扁平表第一个未完成项（阶段推进瞬态）", () => {
    const world = buildGrayHarborWorld();
    world.quests.push(
      makeQuestDef({
        id: "q-fallback",
        title: "回退",
        type: "main",
        stages: [
          { stageIndex: 0, title: "前情", description: "", objectives: [{ objectiveId: "a", description: "旧目标", type: "custom", required: 1 }] },
          { stageIndex: 1, title: "后续", description: "", objectives: [{ objectiveId: "late", description: "后续目标", type: "custom", required: 1 }] },
        ],
        objectives: [{ objectiveId: "top", description: "顶层目标", type: "custom", required: 1 }],
      }),
    );
    const quest = makeQuest({
      id: "q-fallback",
      title: "回退",
      type: "main",
      status: "active",
      stage: 0,
      objectives: [
        makeObjective({ objectiveId: "a", description: "旧目标", completed: true, current: 1 }),
        makeObjective({ objectiveId: "late", description: "后续目标" }),
        makeObjective({ objectiveId: "top", description: "顶层目标", completed: true, current: 1 }),
      ],
    });
    const goal = deriveCurrentGoal(makeInput({ world, quests: [quest] }));
    expect(goal.kind).toBe("objective");
    expect(goal.objective?.objectiveId).toBe("late");
  });

  it("全部目标已完成时进入收尾状态（wrap_up）", () => {
    const world = buildGrayHarborWorld();
    world.quests.push(
      makeQuestDef({
        id: "q-done",
        title: "雾中来信",
        type: "main",
        stages: [
          { stageIndex: 0, title: "终章", description: "", objectives: [{ objectiveId: "a", description: "最后一步", type: "custom", required: 1 }] },
        ],
        successConditions: [],
      }),
    );
    const quest = makeQuest({
      id: "q-done",
      title: "雾中来信",
      type: "main",
      status: "active",
      stage: 0,
      objectives: [makeObjective({ objectiveId: "a", description: "最后一步", completed: true, current: 1 })],
    });
    const goal = deriveCurrentGoal(makeInput({ world, quests: [quest] }));
    expect(goal.kind).toBe("wrap_up");
    expect(goal.summary).toBe("『雾中来信』即将完成");
    expect(goal.detail).toContain("成功条件");
    expect(goal.objective).toBeNull();
    expect(goal.progress).toBe(1);
    expect(goal.questId).toBe("q-done");
    expect(goal.stageTitle).toBe("终章");
  });

  it("无任何任务时提示自由探索", () => {
    const goal = deriveCurrentGoal(makeInput({ quests: [] }));
    expect(goal.kind).toBe("explore");
    expect(goal.summary).toBe("自由探索");
    expect(goal.detail).toBe("与人交谈、探索未至之地，故事会由此展开");
    expect(goal.objective).toBeNull();
  });

  it("有可接任务时提示寻找新任务并列出地点/人物线索", () => {
    const world = buildGrayHarborWorld();
    const dock = locationNamed(world, "港口码头");
    const salt = (world.npcs ?? []).find((n) => n.name === "老盐")!;
    const quests = [
      makeQuest({
        id: "q-a",
        title: "码头疑云",
        type: "side",
        status: "available",
        updatedAt: 100,
        relatedLocations: [dock.id],
        relatedCharacters: [salt.id],
      }),
      makeQuest({ id: "q-b", title: "周常补给", type: "weekly", status: "available", updatedAt: 200 }),
      makeQuest({ id: "q-hidden", title: "暗线", type: "hidden", status: "available" }),
    ];
    const goal = deriveCurrentGoal(makeInput({ world, quests }));
    expect(goal.kind).toBe("explore");
    expect(goal.summary).toBe("寻找新任务");
    expect(goal.detail).toContain("地点：港口码头");
    expect(goal.detail).toContain("人物：老盐");
    expect(goal.detail).not.toContain("暗线");
    // 周任务排在支线前
    expect(goal.detail.indexOf("周常补给")).toBeLessThan(goal.detail.indexOf("码头疑云"));
  });

  it("结局触发后固定为结局终态（优先于一切任务）", () => {
    const world = buildGrayHarborWorld();
    const activeMain = makeQuest({
      id: "q-main",
      title: "主线",
      type: "main",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o" })],
    });
    const goal = deriveCurrentGoal(makeInput({ world, quests: [activeMain], endingId: "ending-dawn" }));
    expect(goal.kind).toBe("ending");
    expect(goal.summary).toBe("结局 · 雾散天明");
    expect(goal.detail).toContain("灯塔重新点燃");
    expect(goal.detail).toContain("可以回档或开启新世界");
    expect(goal.objective).toBeNull();
    expect(goal.progress).toBe(1);
    expect(goal.questId).toBeNull();
  });

  it("摘要控制在 20 字内，超长截断加省略号", () => {
    const world = buildGrayHarborWorld();
    const quest = makeQuest({
      id: "q-long",
      title: "一二三四五六七八九十",
      type: "main",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o", description: "甲乙丙丁戊己庚辛壬癸" })],
    });
    const goal = deriveCurrentGoal(makeInput({ world, quests: [quest] }));
    expect(goal.summary.length).toBe(20);
    expect(goal.summary.endsWith("…")).toBe(true);
  });

  it("actionableHere 与目标地点解析（相邻/不相邻）", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const lighthouse = locationNamed(world, "旧灯塔");
    const player = makeChar({ id: "player-1", name: "旅者", kind: "player", locationId: harbor.id });

    const nearQuest = makeQuest({
      id: "q-near",
      title: "主线",
      type: "main",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o", type: "reach", targetId: dock.id })],
    });
    let goal = deriveCurrentGoal(makeInput({ world, quests: [nearQuest], player, reachableLocationIds: [dock.id] }));
    expect(goal.actionableHere).toBe(true);
    expect(goal.targetLocationId).toBe(dock.id);
    expect(goal.targetCharacterId).toBeNull();

    const farQuest = makeQuest({
      id: "q-far",
      title: "主线",
      type: "main",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o", type: "reach", targetId: lighthouse.id })],
    });
    goal = deriveCurrentGoal(makeInput({ world, quests: [farQuest], player, reachableLocationIds: [dock.id] }));
    expect(goal.actionableHere).toBe(false);
    expect(goal.targetLocationId).toBe(lighthouse.id);
  });

  it("collect 目标不解析地点/角色，talk 目标看 NPC 是否在场", () => {
    const world = buildGrayHarborWorld();
    const dock = locationNamed(world, "港口码头");
    const mapItem = world.items.find((i) => i.name === "旧海图")!;
    const salt = (world.npcs ?? []).find((n) => n.name === "老盐")!;

    const collectQuest = makeQuest({
      id: "q-collect",
      title: "收集",
      type: "side",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o", type: "collect", targetId: mapItem.id })],
    });
    let goal = deriveCurrentGoal(makeInput({ world, quests: [collectQuest] }));
    expect(goal.targetLocationId).toBeNull();
    expect(goal.targetCharacterId).toBeNull();
    expect(goal.actionableHere).toBe(false);

    const saltChar = makeChar({ id: salt.id, name: salt.name, locationId: dock.id });
    const talkQuest = makeQuest({
      id: "q-talk",
      title: "问询",
      type: "side",
      status: "active",
      objectives: [makeObjective({ objectiveId: "o", type: "talk", targetId: salt.id })],
    });
    goal = deriveCurrentGoal(makeInput({ world, quests: [talkQuest], characters: [saltChar], npcsHere: [saltChar] }));
    expect(goal.targetCharacterId).toBe(salt.id);
    expect(goal.targetLocationId).toBeNull();
    expect(goal.actionableHere).toBe(true);
  });
});

describe("当前阶段目标对齐（questStageObjectives / questDefinitionOf）", () => {
  it("扁平表乱序且混入其它阶段目标时，只返回当前阶段目标并按阶段定义顺序", () => {
    const world = buildGrayHarborWorld();
    world.quests.push(
      makeQuestDef({
        id: "q",
        title: "对齐",
        type: "main",
        stages: [
          {
            stageIndex: 0,
            title: "S0",
            description: "",
            objectives: [
              { objectiveId: "b", description: "b", type: "custom", required: 1 },
              { objectiveId: "a", description: "a", type: "custom", required: 1 },
            ],
          },
        ],
        objectives: [{ objectiveId: "top", description: "top", type: "custom", required: 1 }],
      }),
    );
    const quest = makeQuest({
      id: "q",
      title: "对齐",
      type: "main",
      status: "active",
      stage: 0,
      objectives: [
        makeObjective({ objectiveId: "top" }),
        makeObjective({ objectiveId: "a" }),
        makeObjective({ objectiveId: "b" }),
      ],
    });
    const def = questDefinitionOf(world, quest);
    expect(questStageObjectives(quest, def).map((o) => o.objectiveId)).toEqual(["b", "a"]);
    // 定义缺失（且无快照）时返回空
    expect(questStageObjectives(quest, undefined)).toEqual([]);
  });

  it("周任务查定义回退 weeklyDefinition 快照，并能取到当前阶段目标", () => {
    const world = buildGrayHarborWorld();
    const snapshot = makeQuestDef({
      id: "weekly-1",
      title: "周任务定义",
      type: "weekly",
      stages: [
        {
          stageIndex: 0,
          title: "周阶段",
          description: "",
          objectives: [{ objectiveId: "w-obj", description: "周目标", type: "custom", required: 1 }],
        },
      ],
    });
    const weekly = makeQuest({
      id: "w-inst",
      definitionId: "weekly-1",
      title: "周任务定义",
      type: "weekly",
      status: "active",
      weeklyDefinition: snapshot,
      objectives: [makeObjective({ objectiveId: "w-obj", description: "周目标" })],
    });
    expect(questDefinitionOf(world, weekly)).toBe(snapshot);
    const goal = deriveCurrentGoal(makeInput({ world, quests: [weekly] }));
    expect(goal.objective?.objectiveId).toBe("w-obj");
    expect(goal.stageTitle).toBe("周阶段");
    // 普通任务按 definitionId 查 world.quests
    const mainDef = world.quests.find((q) => q.type === "main")!;
    const normal = makeQuest({ id: "n", definitionId: mainDef.id, title: mainDef.title, type: "main", status: "active" });
    expect(questDefinitionOf(world, normal)).toBe(mainDef);
  });
});

describe("任务展示排序 sortQuestsForDisplay", () => {
  it("主线 > 周任务 > 支线 > 隐藏，同类按更新时间倒序", () => {
    const quests = [
      makeQuest({ id: "hidden", title: "h", type: "hidden", status: "active", updatedAt: 1 }),
      makeQuest({ id: "side-new", title: "s1", type: "side", status: "active", updatedAt: 200 }),
      makeQuest({ id: "side-old", title: "s2", type: "side", status: "active", updatedAt: 100 }),
      makeQuest({ id: "weekly", title: "w", type: "weekly", status: "active", updatedAt: 1 }),
      makeQuest({ id: "main", title: "m", type: "main", status: "active", updatedAt: 1 }),
    ];
    expect(sortQuestsForDisplay(quests).map((q) => q.id)).toEqual([
      "main",
      "weekly",
      "side-new",
      "side-old",
      "hidden",
    ]);
  });
});

describe("摘要格式化 formatGoalSummary", () => {
  it("目标/收尾带进度百分比，探索与结局原样返回", () => {
    expect(formatGoalSummary(makeGoal({ kind: "objective", summary: "主线 · 进灯塔", progress: 0.5 }))).toBe(
      "主线 · 进灯塔（50%）",
    );
    expect(formatGoalSummary(makeGoal({ kind: "wrap_up", summary: "『雾中来信』即将完成", progress: 1 }))).toBe(
      "『雾中来信』即将完成（100%）",
    );
    expect(formatGoalSummary(makeGoal({ kind: "explore", summary: "自由探索" }))).toBe("自由探索");
    expect(formatGoalSummary(makeGoal({ kind: "ending", summary: "结局 · 雾散天明" }))).toBe("结局 · 雾散天明");
  });
});

describe("教程完成判定 matchTutorialCompletion", () => {
  it("event 条件：命中事件类型即完成，targetId 兼容匹配多种字段", () => {
    const events = [
      makeEvent({ type: "PLAYER_MOVED", payload: { toLocationId: "loc-1" } }),
      makeEvent({ type: "TALKED", payload: { characterId: "npc-1" }, targetIds: ["npc-2"] }),
      makeEvent({ type: "QUEST_ACCEPTED", payload: { questId: "q-1" } }),
    ];
    expect(matchTutorialCompletion({ kind: "event", eventType: "PLAYER_MOVED" }, events, [])).toBe(true);
    expect(matchTutorialCompletion({ kind: "event", eventType: "PLAYER_MOVED", targetId: "loc-1" }, events, [])).toBe(true);
    expect(matchTutorialCompletion({ kind: "event", eventType: "PLAYER_MOVED", targetId: "loc-2" }, events, [])).toBe(false);
    // payload.characterId
    expect(matchTutorialCompletion({ kind: "event", eventType: "TALKED", targetId: "npc-1" }, events, [])).toBe(true);
    // event.targetIds
    expect(matchTutorialCompletion({ kind: "event", eventType: "TALKED", targetId: "npc-2" }, events, [])).toBe(true);
    // payload.questId
    expect(matchTutorialCompletion({ kind: "event", eventType: "QUEST_ACCEPTED", targetId: "q-1" }, events, [])).toBe(true);
    // 未发生过的事件类型
    expect(matchTutorialCompletion({ kind: "event", eventType: "NOT_HAPPENED" }, events, [])).toBe(false);
  });

  it("questAccepted 条件：等价于 QUEST_ACCEPTED，可限定 questId", () => {
    const events = [makeEvent({ type: "QUEST_ACCEPTED", payload: { questId: "q-1" } })];
    expect(matchTutorialCompletion({ kind: "questAccepted" }, events, [])).toBe(true);
    expect(matchTutorialCompletion({ kind: "questAccepted", questId: "q-1" }, events, [])).toBe(true);
    expect(matchTutorialCompletion({ kind: "questAccepted", questId: "q-2" }, events, [])).toBe(false);
  });

  it("objectiveCompleted 条件：进度事件达标或任务状态已标记完成", () => {
    const quests = [
      makeQuest({
        id: "q-1",
        title: "T",
        type: "main",
        status: "active",
        objectives: [
          makeObjective({ objectiveId: "o-1" }),
          makeObjective({ objectiveId: "o-2", completed: true, current: 1 }),
        ],
      }),
    ];
    // 事件侧：1/3 未达标且状态未完成 → false
    const partial = [
      makeEvent({ type: "QUEST_OBJECTIVE_PROGRESS", payload: { questId: "q-1", objectiveId: "o-1", current: 1, required: 3 } }),
    ];
    expect(matchTutorialCompletion({ kind: "objectiveCompleted", questId: "q-1", objectiveId: "o-1" }, partial, quests)).toBe(false);
    // 事件侧：current >= required → true
    const done = [
      makeEvent({ type: "QUEST_OBJECTIVE_PROGRESS", payload: { questId: "q-1", objectiveId: "o-1", current: 3, required: 3 } }),
    ];
    expect(matchTutorialCompletion({ kind: "objectiveCompleted", questId: "q-1", objectiveId: "o-1" }, done, [])).toBe(true);
    // 状态侧：completed === true → true
    expect(matchTutorialCompletion({ kind: "objectiveCompleted", questId: "q-1", objectiveId: "o-2" }, [], quests)).toBe(true);
  });

  it("manual 条件恒为 false（只能由玩家点「下一步」）", () => {
    const events = [makeEvent({ type: "ANY", payload: { questId: "q-1", current: 9, required: 1 } })];
    const quests = [
      makeQuest({
        id: "q-1",
        title: "T",
        type: "main",
        status: "active",
        objectives: [makeObjective({ objectiveId: "o-1", completed: true, current: 1 })],
      }),
    ];
    expect(matchTutorialCompletion({ kind: "manual" }, events, quests)).toBe(false);
  });
});
