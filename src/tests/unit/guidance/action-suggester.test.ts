/**
 * 推荐行动推导层（modules/guidance/action-suggester）单元测试。
 *
 * 覆盖：pathToward 的多跳路径/双向边/单向边/不可达；reach 相邻与不相邻两段式；talk 在场/不在场/无目标；
 * kill 在场与伏击链；custom → investigate 与地点 move 链；collect 背包不足的两种兜底与背包已足；
 * 按钮区兜底非空（探索建议 / 状态不佳休息 / 最终休息观望）、去重规则与上限 5 条、priority 升序。
 * 全部为纯函数直测（构造内存对象 + 灰鸦港世界数据，不启动 GameRuntime）。
 */

import { describe, expect, it } from "vitest";
import {
  pathToward,
  suggestActions,
  type ReachableLocation,
  type SuggestActionsInput,
} from "@/modules/guidance/action-suggester";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import type {
  CharacterState,
  GuidanceGoal,
  ObjectiveProgress,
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

/** 造 GuidanceGoal（缺省：无焦点目标的 explore） */
function makeGoal(overrides: Partial<GuidanceGoal> & { objective: ObjectiveProgress | null }): GuidanceGoal {
  return {
    kind: overrides.objective ? "objective" : "explore",
    questId: null,
    questTitle: "",
    questType: null,
    stageIndex: 0,
    stageTitle: "",
    summary: "",
    detail: "",
    targetLocationId: null,
    targetCharacterId: null,
    progress: 0,
    actionableHere: false,
    ...overrides,
  };
}

/** 造推荐行动推导输入（缺省：满状态玩家、无任务无可达） */
function makeInput(overrides: Partial<SuggestActionsInput> & { goal: GuidanceGoal }): SuggestActionsInput {
  return {
    world: buildGrayHarborWorld(),
    player: makeChar({ id: "player-1", name: "旅者", kind: "player" }),
    quests: [],
    characters: [],
    npcsHere: [],
    reachableLocations: [],
    inventory: [],
    availableQuests: [],
    currentLocationId: "loc-1",
    ...overrides,
  };
}

function locationNamed(world: WorldDefinition, name: string) {
  return world.locations.find((l) => l.name === name)!;
}

function reachable(...defs: WorldDefinition["locations"]): ReachableLocation[] {
  return defs.map((d) => ({ ...d }));
}

describe("路径推导 pathToward", () => {
  it("多跳路径不含起点，终点为最后一项", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const lighthouse = locationNamed(world, "旧灯塔");
    expect(pathToward(world, harbor.id, lighthouse.id)).toEqual([dock.id, lighthouse.id]);
    expect(pathToward(world, harbor.id, dock.id)).toEqual([dock.id]);
  });

  it("双向边可反向通行，单向边不可反向", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const lighthouse = locationNamed(world, "旧灯塔");
    world.connections = [
      { id: "c-bi", fromId: harbor.id, toId: dock.id, travelMinutes: 10, bidirectional: true },
      { id: "c-one", fromId: dock.id, toId: lighthouse.id, travelMinutes: 30, bidirectional: false },
    ];
    expect(pathToward(world, dock.id, harbor.id)).toEqual([harbor.id]); // 双向边反向可走
    expect(pathToward(world, dock.id, lighthouse.id)).toEqual([lighthouse.id]); // 单向边顺向可走
    expect(pathToward(world, lighthouse.id, dock.id)).toEqual([]); // 单向边反向不可走
    expect(pathToward(world, harbor.id, lighthouse.id)).toEqual([dock.id, lighthouse.id]);
  });

  it("不可达或起点即终点返回空数组", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const cove = locationNamed(world, "沉船湾");
    world.connections = [];
    expect(pathToward(world, harbor.id, cove.id)).toEqual([]);
    expect(pathToward(world, harbor.id, harbor.id)).toEqual([]);
  });
});

describe("推荐行动推导 suggestActions（按目标类型）", () => {
  it("reach 目标相邻：出单条 move 可直接点按", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const goal = makeGoal({
      questType: "main",
      objective: makeObjective({ objectiveId: "o", type: "reach", targetId: dock.id, description: "前往码头" }),
    });
    const actions = suggestActions(
      makeInput({ world, goal, currentLocationId: harbor.id, reachableLocations: reachable(dock) }),
    );
    // 唯一可达地点与目标重合，探索兜底去重后只剩一条
    expect(actions).toHaveLength(1);
    expect(actions[0].actionType).toBe("move");
    expect(actions[0].parameters).toEqual({ toLocationId: dock.id });
    expect(actions[0].label).toBe("前往 港口码头");
    expect(actions[0].priority).toBe(1);
    expect(actions[0].steps).toEqual([]);
    expect(actions[0].id).toBe(`move:${dock.id}:${JSON.stringify({ toLocationId: dock.id })}:goal`);
  });

  it("reach 目标不相邻：出逐段 move 的两段式 steps（首步 label 含下一跳）", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const forest = locationNamed(world, "雾霭森林");
    const guild = locationNamed(world, "商会大厅");
    const lighthouse = locationNamed(world, "旧灯塔");
    const goal = makeGoal({
      questType: "main",
      objective: makeObjective({ objectiveId: "o", type: "reach", targetId: lighthouse.id, description: "进入旧灯塔" }),
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        currentLocationId: harbor.id,
        reachableLocations: reachable(dock, forest, guild),
      }),
    );
    const main = actions[0];
    expect(main.actionType).toBe("move");
    expect(main.parameters).toEqual({ toLocationId: lighthouse.id });
    expect(main.label).toBe("前往 旧灯塔");
    expect(main.reason).toBe("目标在 旧灯塔，需先到 港口码头");
    expect(main.priority).toBe(1);
    expect(main.steps.map((s) => s.actionType)).toEqual(["move", "move"]);
    expect(main.steps[0].label).toBe("前往 旧灯塔（先到 港口码头）");
    expect(main.steps[0].parameters).toEqual({ toLocationId: dock.id });
    expect(main.steps[1].label).toBe("前往 旧灯塔");
    expect(main.steps[1].parameters).toEqual({ toLocationId: lighthouse.id });
    expect(main.steps.every((s) => s.done === false)).toBe(true);
    expect(actions.length).toBeLessThanOrEqual(5);
  });

  it("talk 目标在场：直接出 talk 行动", () => {
    const world = buildGrayHarborWorld();
    const lighthouse = locationNamed(world, "旧灯塔");
    const ilan = (world.npcs ?? []).find((n) => n.name === "雾祷者·伊兰")!;
    const ilanChar = makeChar({ id: ilan.id, name: ilan.name, locationId: lighthouse.id });
    const goal = makeGoal({
      questType: "main",
      objective: makeObjective({ objectiveId: "o", type: "talk", targetId: ilan.id, description: "与教团成员交谈" }),
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        currentLocationId: lighthouse.id,
        characters: [ilanChar],
        npcsHere: [ilanChar],
      }),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0].actionType).toBe("talk");
    expect(actions[0].parameters).toEqual({});
    expect(actions[0].targetIds).toEqual([ilan.id]);
    expect(actions[0].label).toBe("与 雾祷者·伊兰 交谈");
    expect(actions[0].priority).toBe(1);
    expect(actions[0].steps).toEqual([]);
  });

  it("talk 目标不在场：出 move 链且末步为 talk", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const forest = locationNamed(world, "雾霭森林");
    const guild = locationNamed(world, "商会大厅");
    const ilan = (world.npcs ?? []).find((n) => n.name === "雾祷者·伊兰")!;
    const ilanChar = makeChar({ id: ilan.id, name: ilan.name, locationId: locationNamed(world, "旧灯塔").id });
    const goal = makeGoal({
      questType: "main",
      objective: makeObjective({ objectiveId: "o", type: "talk", targetId: ilan.id, description: "与教团成员交谈" }),
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        currentLocationId: harbor.id,
        characters: [ilanChar],
        reachableLocations: reachable(dock, forest, guild),
      }),
    );
    const talk = actions[0];
    expect(talk.actionType).toBe("talk");
    expect(talk.targetIds).toEqual([ilan.id]);
    expect(talk.label).toBe("前往 旧灯塔 找 雾祷者·伊兰");
    expect(talk.priority).toBe(1);
    // steps：逐段 move + 末步 talk
    expect(talk.steps.map((s) => s.actionType)).toEqual(["move", "move", "talk"]);
    expect(talk.steps[0].parameters).toEqual({ toLocationId: dock.id });
    expect(talk.steps[1].parameters).toEqual({ toLocationId: locationNamed(world, "旧灯塔").id });
    expect(talk.steps[2].targetIds).toEqual([ilan.id]);
    expect(talk.steps.every((s) => s.done === false)).toBe(true);
  });

  it("talk 无 targetId：对在场 NPC 各出一条打听线索（关联人物优先）", () => {
    const world = buildGrayHarborWorld();
    const dock = locationNamed(world, "港口码头");
    const guild = locationNamed(world, "商会大厅");
    const salt = (world.npcs ?? []).find((n) => n.name === "老盐")!;
    const clerk = (world.npcs ?? []).find((n) => n.name === "账房先生·霍恩")!;
    const saltChar = makeChar({ id: salt.id, name: salt.name, locationId: dock.id });
    const clerkChar = makeChar({ id: clerk.id, name: clerk.name, locationId: guild.id });
    const goal = makeGoal({
      questId: "q1",
      objective: makeObjective({ objectiveId: "o", type: "talk", description: "打听失踪者的下落" }),
    });
    const quest = makeQuest({
      id: "q1",
      title: "委托",
      type: "side",
      status: "active",
      relatedCharacters: [salt.id],
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        quests: [quest],
        currentLocationId: dock.id,
        characters: [saltChar, clerkChar],
        npcsHere: [clerkChar, saltChar],
      }),
    );
    const talks = actions.filter((a) => a.actionType === "talk");
    expect(talks.map((a) => a.targetIds[0])).toEqual([salt.id, clerk.id]); // 关联人物排前
    expect(talks[0].label).toBe("与 老盐 交谈，打听线索");
    expect(talks[0].priority).toBe(2);
    expect(talks.every((a) => a.steps.length === 0)).toBe(true);
  });

  it("kill 目标在场出 attack，不在场出伏击 move 链", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const lighthouse = locationNamed(world, "旧灯塔");
    const ilan = (world.npcs ?? []).find((n) => n.name === "雾祷者·伊兰")!;
    const ilanChar = makeChar({ id: ilan.id, name: ilan.name, locationId: lighthouse.id });

    // 在场
    const goalHere = makeGoal({
      objective: makeObjective({ objectiveId: "o", type: "kill", targetId: ilan.id, description: "击败教团守卫" }),
    });
    let actions = suggestActions(
      makeInput({ world, goal: goalHere, currentLocationId: lighthouse.id, characters: [ilanChar], npcsHere: [ilanChar] }),
    );
    expect(actions[0].actionType).toBe("attack");
    expect(actions[0].targetIds).toEqual([ilan.id]);
    expect(actions[0].label).toBe("攻击 雾祷者·伊兰");
    expect(actions[0].priority).toBe(1);

    // 不在场：steps 链去其 locationId
    const goalAway = makeGoal({
      objective: makeObjective({ objectiveId: "o", type: "kill", targetId: ilan.id, description: "击败教团守卫" }),
    });
    actions = suggestActions(
      makeInput({
        world,
        goal: goalAway,
        currentLocationId: harbor.id,
        characters: [ilanChar],
        reachableLocations: reachable(dock),
      }),
    );
    const attack = actions[0];
    expect(attack.actionType).toBe("attack");
    expect(attack.label).toBe("前往 旧灯塔 伏击 雾祷者·伊兰");
    expect(attack.steps.map((s) => s.parameters.toLocationId)).toEqual([dock.id, lighthouse.id]);
  });

  it("custom 目标无地点指向：出 investigate", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const goal = makeGoal({
      questId: "q1",
      questType: "main",
      objective: makeObjective({ objectiveId: "obj-custom", type: "custom", description: "查明雾的来源" }),
    });
    const actions = suggestActions(makeInput({ world, goal, currentLocationId: harbor.id }));
    const inv = actions.find((a) => a.actionType === "investigate")!;
    expect(inv.parameters).toEqual({ questId: "q1", objectiveId: "obj-custom", progress: 1 });
    expect(inv.label).toBe("调查：查明雾的来源");
    expect(inv.priority).toBe(2);
    expect(inv.steps).toEqual([]);
  });

  it("custom 目标为地点且不在当前地点：按 reach 规则出 move 链", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const lighthouse = locationNamed(world, "旧灯塔");
    const goal = makeGoal({
      objective: makeObjective({ objectiveId: "o", type: "custom", targetId: lighthouse.id, description: "在灯塔下汇合" }),
    });
    const actions = suggestActions(
      makeInput({ world, goal, currentLocationId: harbor.id, reachableLocations: reachable(dock) }),
    );
    const move = actions.find((a) => a.actionType === "move" && a.targetIds.includes(lighthouse.id))!;
    expect(move.priority).toBe(1);
    expect(move.steps.map((s) => s.parameters.toLocationId)).toEqual([dock.id, lighthouse.id]);
    expect(actions.some((a) => a.actionType === "investigate")).toBe(false);
  });

  it("collect 背包不足且关联人物在场：出 talk（或许能获得）", () => {
    const world = buildGrayHarborWorld();
    const dock = locationNamed(world, "港口码头");
    const mapItem = world.items.find((i) => i.name === "旧海图")!;
    const salt = (world.npcs ?? []).find((n) => n.name === "老盐")!;
    const saltChar = makeChar({ id: salt.id, name: salt.name, locationId: dock.id });
    const goal = makeGoal({
      questId: "q1",
      objective: makeObjective({ objectiveId: "o", type: "collect", targetId: mapItem.id, description: "收集旧海图" }),
    });
    const quest = makeQuest({
      id: "q1",
      title: "交付海图",
      type: "side",
      status: "active",
      relatedCharacters: [salt.id],
      relatedLocations: [locationNamed(world, "商会大厅").id],
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        quests: [quest],
        currentLocationId: dock.id,
        characters: [saltChar],
        npcsHere: [saltChar],
        inventory: [],
      }),
    );
    const talk = actions.find((a) => a.actionType === "talk")!;
    expect(talk.targetIds).toEqual([salt.id]);
    expect(talk.reason).toBe("或许能获得 旧海图");
    expect(talk.priority).toBe(2);
  });

  it("collect 背包不足且无关联人物在场：前往关联地点寻找", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const guild = locationNamed(world, "商会大厅");
    const mapItem = world.items.find((i) => i.name === "旧海图")!;
    const ilan = (world.npcs ?? []).find((n) => n.name === "雾祷者·伊兰")!;
    const goal = makeGoal({
      questId: "q1",
      objective: makeObjective({ objectiveId: "o", type: "collect", targetId: mapItem.id, description: "收集旧海图" }),
    });
    const quest = makeQuest({
      id: "q1",
      title: "交付海图",
      type: "side",
      status: "active",
      relatedCharacters: [ilan.id], // 不在场
      relatedLocations: [guild.id],
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        quests: [quest],
        currentLocationId: harbor.id,
        reachableLocations: reachable(guild),
        inventory: [],
      }),
    );
    const move = actions.find((a) => a.actionType === "move" && a.targetIds.includes(guild.id))!;
    expect(move.reason).toBe("寻找 旧海图");
    expect(move.priority).toBe(2);
    expect(move.steps).toEqual([]); // 关联地点相邻，直达
  });

  it("collect 背包已足：不再给出寻找类建议", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const guild = locationNamed(world, "商会大厅");
    const mapItem = world.items.find((i) => i.name === "旧海图")!;
    const goal = makeGoal({
      questId: "q1",
      objective: makeObjective({ objectiveId: "o", type: "collect", targetId: mapItem.id, description: "收集旧海图" }),
    });
    const quest = makeQuest({
      id: "q1",
      title: "交付海图",
      type: "side",
      status: "active",
      relatedLocations: [guild.id],
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        quests: [quest],
        currentLocationId: harbor.id,
        reachableLocations: reachable(guild),
        inventory: [{ itemId: mapItem.id, quantity: 1 }],
      }),
    );
    expect(actions.some((a) => a.reason.includes("旧海图"))).toBe(false);
    expect(actions.every((a) => a.priority >= 3)).toBe(true); // 只剩兜底建议
  });
});

describe("兜底、去重与上限", () => {
  it("无任务无目标时按钮区仍有探索建议（按访问次数升序取最陌生的 2 个）", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const dock = locationNamed(world, "港口码头");
    const forest = locationNamed(world, "雾霭森林");
    const guild = locationNamed(world, "商会大厅");
    const actions = suggestActions(
      makeInput({
        world,
        goal: makeGoal({ objective: null }),
        currentLocationId: harbor.id,
        reachableLocations: [
          { ...dock, visitedCount: 3 },
          { ...forest, visitedCount: 0 },
          { ...guild, visitedCount: 1 },
        ],
      }),
    );
    expect(actions.length).toBeGreaterThan(0);
    expect(actions).toHaveLength(2);
    expect(actions.map((a) => a.label)).toEqual(["探索：前往 雾霭森林", "探索：前往 商会大厅"]);
    expect(actions.every((a) => a.actionType === "move" && a.priority === 4 && a.reason === "自由探索")).toBe(true);
    expect(actions.every((a) => a.steps.length === 0)).toBe(true);
  });

  it("状态不佳时补一条休息恢复建议", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const player = makeChar({ id: "player-1", name: "旅者", kind: "player", hp: 10, maxHp: 100 });
    const actions = suggestActions(
      makeInput({ world, goal: makeGoal({ objective: null }), player, currentLocationId: harbor.id }),
    );
    const rest = actions.find((a) => a.actionType === "rest")!;
    expect(rest.label).toBe("休息恢复");
    expect(rest.parameters).toEqual({ hours: 1 });
    expect(rest.priority).toBe(3);
    expect(rest.reason).toBe("状态不佳");
  });

  it("最终兜底：状态良好且无可达/可接时给一条休息观望", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const actions = suggestActions(
      makeInput({ world, goal: makeGoal({ objective: null }), currentLocationId: harbor.id, reachableLocations: [] }),
    );
    expect(actions).toHaveLength(1);
    expect(actions[0].actionType).toBe("rest");
    expect(actions[0].parameters).toEqual({ hours: 1 });
    expect(actions[0].label).toBe("休息观望");
    expect(actions[0].steps).toEqual([]);
  });

  it("去重：相同 (actionType, targetIds, parameters) 只保留 priority 最小者", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const guild = locationNamed(world, "商会大厅");
    const mapItem = world.items.find((i) => i.name === "旧海图")!;
    const goal = makeGoal({
      questId: "q1",
      objective: makeObjective({ objectiveId: "o", type: "collect", targetId: mapItem.id, description: "收集旧海图" }),
    });
    // 关联地点重复两次 → 生成两条同键候选
    const quest = makeQuest({
      id: "q1",
      title: "交付海图",
      type: "side",
      status: "active",
      relatedLocations: [guild.id, guild.id],
    });
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        quests: [quest],
        currentLocationId: harbor.id,
        reachableLocations: reachable(guild),
      }),
    );
    const moves = actions.filter((a) => a.actionType === "move" && a.targetIds.includes(guild.id));
    expect(moves).toHaveLength(1);
    expect(moves[0].priority).toBe(2); // 保留 goal 侧 priority 2，而非探索兜底的 4
  });

  it("上限 5 条且按 priority 升序返回", () => {
    const world = buildGrayHarborWorld();
    const lighthouse = locationNamed(world, "旧灯塔");
    const ilan = (world.npcs ?? []).find((n) => n.name === "雾祷者·伊兰")!;
    const ilanChar = makeChar({ id: ilan.id, name: ilan.name, locationId: lighthouse.id });
    const goal = makeGoal({
      objective: makeObjective({ objectiveId: "o", type: "talk", targetId: ilan.id, description: "与教团成员交谈" }),
    });
    const availableQuests = Array.from({ length: 6 }, (_, i) =>
      makeQuest({ id: `q-${i}`, title: `委托${i}`, type: "side", status: "available" }),
    );
    const actions = suggestActions(
      makeInput({
        world,
        goal,
        currentLocationId: lighthouse.id,
        characters: [ilanChar],
        npcsHere: [ilanChar],
        availableQuests,
      }),
    );
    expect(actions).toHaveLength(5);
    expect(actions[0].actionType).toBe("talk"); // priority 1 最先
    expect(actions.filter((a) => a.actionType === "accept_quest")).toHaveLength(4);
    for (let i = 1; i < actions.length; i += 1) {
      expect(actions[i - 1].priority).toBeLessThanOrEqual(actions[i].priority);
    }
  });

  it("hidden 可接任务不进入 accept_quest 兜底", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const availableQuests = [
      makeQuest({ id: "q-hidden", title: "暗线委托", type: "hidden", status: "available" }),
      makeQuest({ id: "q-side", title: "明线委托", type: "side", status: "available" }),
    ];
    const actions = suggestActions(
      makeInput({
        world,
        goal: makeGoal({ objective: null }),
        currentLocationId: harbor.id,
        availableQuests,
      }),
    );
    expect(
      actions.filter((a) => a.actionType === "accept_quest").map((a) => a.parameters.questId),
    ).toEqual(["q-side"]);
    expect(actions.some((a) => a.label.includes("暗线委托"))).toBe(false);
  });

  it("回归：targetIds 只能放角色/地点 id（accept_quest 的任务 id 必须走 parameters）", () => {
    // action-validator 第 4 步会拒绝非角色/地点的 targetIds（target_not_found），
    // 曾导致「接受任务」推荐按钮被静默拒绝、教程无法推进。
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const locationIds = new Set(world.locations.map((l) => l.id));
    const charIds = new Set([makeChar({ id: "npc-1", name: "老盐" }).id]);
    const availableQuests = [makeQuest({ id: "q-main", title: "雾中的失踪者", type: "main", status: "available" })];

    const actions = suggestActions(
      makeInput({
        world,
        goal: makeGoal({ objective: null }),
        currentLocationId: harbor.id,
        availableQuests,
      }),
    );

    expect(actions.some((a) => a.actionType === "accept_quest")).toBe(true);
    for (const a of actions) {
      for (const t of a.targetIds) {
        expect(locationIds.has(t) || charIds.has(t)).toBe(true);
      }
      for (const s of a.steps) {
        for (const t of s.targetIds) {
          expect(locationIds.has(t) || charIds.has(t)).toBe(true);
        }
      }
    }
    // accept_quest 的 targetIds 必须为空，任务 id 走 parameters.questId
    for (const a of actions.filter((x) => x.actionType === "accept_quest")) {
      expect(a.targetIds).toEqual([]);
      expect(typeof a.parameters.questId).toBe("string");
    }
  });

  it("回归：id 唯一性不依赖 targetIds（accept_quest 多任务不撞 key）", () => {
    const world = buildGrayHarborWorld();
    const harbor = locationNamed(world, "灰鸦港");
    const availableQuests = [
      makeQuest({ id: "q-1", title: "委托一", type: "main", status: "available" }),
      makeQuest({ id: "q-2", title: "委托二", type: "side", status: "available" }),
    ];
    const actions = suggestActions(
      makeInput({
        world,
        goal: makeGoal({ objective: null }),
        currentLocationId: harbor.id,
        availableQuests,
      }),
    );
    const ids = actions.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
