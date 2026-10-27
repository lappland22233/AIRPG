/**
 * 周任务目标推进：状态型目标（reach/collect）按权威状态求值、事件型目标（talk/kill）
 * 按触发事件累计 → 目标全部完成后 QUEST_COMPLETED + 奖励事件；
 * 且周任务无 timeoutTurns，不被 checkQuestTimeouts 误伤。
 */

import { describe, expect, it } from "vitest";
import { buildWeeklyQuests } from "@/modules/engine/weekly-quest-engine";
import {
  checkQuestTimeouts,
  deriveQuestEvents,
  questDefinitionOf,
} from "@/modules/engine/quest-engine";
import { applyEvent, applyEvents, createEmptyState, type GameState } from "@/modules/engine/game-state";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import { createDefaultWeeklyQuestRules } from "@/modules/world/world-schema";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import { uuid } from "@/db/uuid";
import type {
  GameEvent,
  ObjectiveDefinition,
  QuestDefinition,
  WeeklyQuestTemplate,
  WorldDefinition,
} from "@/types";

function weeklyWorld(): WorldDefinition {
  const world = testWorld();
  world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 1 };
  return world;
}

function gameEvent(state: GameState, type: string, payload: Record<string, unknown>): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-test",
    seq: 1,
    type,
    targetIds: [],
    payload,
    occurredAt: state.worldTime,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: "B",
  };
}

/** 构造「已接取单个周任务」的状态：玩家 + 模板生成的周任务（走 ASSIGNED 事件） */
function stateWithWeeklyQuest(
  world: WorldDefinition,
  objective: ObjectiveDefinition,
  rewards: WeeklyQuestTemplate["rewards"],
): { state: GameState; playerId: string; questId: string } {
  world.weeklyQuestPool = [
    {
      id: "tpl-progress",
      title: "推进测试",
      description: "推进测试",
      objectives: [objective],
      rewards,
    },
  ];
  const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
  player.timelineId = state.timelineId;
  state.characters.set(player.id, player);

  const [def] = buildWeeklyQuests(world, 0);
  applyEvent(
    state,
    gameEvent(state, "WEEKLY_QUEST_ASSIGNED", {
      questId: def.id,
      weekIndex: 0,
      expiresAtWorldTime: 10080,
      definition: def,
    }),
  );
  return { state, playerId: player.id, questId: def.id };
}

describe("周任务目标推进与完成", () => {
  it("reach 状态型：玩家已在目标地点即完成，产出 QUEST_COMPLETED + 奖励事件", () => {
    const world = weeklyWorld();
    const loc = world.locations.find((l) => l.name === "旧灯塔")!;
    const gold = world.currencies[0].id;
    const { state, playerId, questId } = stateWithWeeklyQuest(
      world,
      { objectiveId: "d1", description: `前往「${loc.name}」`, type: "reach", targetId: loc.id, required: 1 },
      { experience: 45, currencies: { [gold]: 30 } },
    );
    state.characters.get(playerId)!.locationId = loc.id;

    const derived = deriveQuestEvents(state, []);
    const types = derived.map((e) => e.type);
    expect(types).toContain("QUEST_OBJECTIVE_PROGRESS");
    expect(types).toContain("QUEST_COMPLETED");

    const progress = derived.find((e) => e.type === "QUEST_OBJECTIVE_PROGRESS")!;
    expect(progress.payload).toMatchObject({ questId, objectiveId: "d1", current: 1, required: 1 });
    const exp = derived.find((e) => e.type === "EXPERIENCE_GAINED")!;
    expect(exp.payload).toMatchObject({ characterId: playerId, amount: 45 });
    const goldEvent = derived.find((e) => e.type === "GOLD_CHANGED")!;
    expect(goldEvent.payload).toMatchObject({ currencyId: gold, delta: 30 });
  });

  it("collect 状态型：按背包数量推进，数量足够即完成", () => {
    const world = weeklyWorld();
    const item = world.items[0];
    const { state, playerId, questId } = stateWithWeeklyQuest(
      world,
      { objectiveId: "d1", description: `收集 2 个「${item.name}」`, type: "collect", targetId: item.id, required: 2 },
      { experience: 50 },
    );
    const player = state.characters.get(playerId)!;

    // 数量不足：不完成
    player.inventory.push({ itemId: item.id, quantity: 1 });
    let derived = deriveQuestEvents(state, []);
    expect(derived.some((e) => e.type === "QUEST_COMPLETED")).toBe(false);
    applyEvents(state, derived.map((p) => gameEvent(state, p.type, p.payload)));

    // 数量足够：推进 + 完成
    player.inventory.push({ itemId: item.id, quantity: 1 });
    derived = deriveQuestEvents(state, []);
    const types = derived.map((e) => e.type);
    expect(types).toContain("QUEST_OBJECTIVE_PROGRESS");
    expect(types).toContain("QUEST_COMPLETED");
    expect(derived.find((e) => e.type === "EXPERIENCE_GAINED")!.payload.amount).toBe(50);
    // 纯函数契约（P1-5）：派生不改权威状态，进度/完成一律由事件归约写入
    expect(state.quests.get(questId)!.objectives[0].completed).toBe(false);
    applyEvents(state, derived.map((p) => gameEvent(state, p.type, p.payload)));
    expect(state.quests.get(questId)!.objectives[0].completed).toBe(true);
  });

  it("talk 事件型：交谈事件累计到 required 即完成", () => {
    const world = weeklyWorld();
    const npc = world.npcs![0];
    const { state, questId } = stateWithWeeklyQuest(
      world,
      { objectiveId: "d1", description: `与「${npc.name}」交谈`, type: "talk", targetId: npc.id, required: 1 },
      { experience: 20 },
    );

    const derived = deriveQuestEvents(state, [gameEvent(state, "CHARACTER_TALKED", { characterId: npc.id, topic: "雾" })]);
    expect(derived.map((e) => e.type)).toContain("QUEST_COMPLETED");
    expect(state.quests.get(questId)!.status).toBe("active"); // 事件尚未归约，状态由事件推进
    applyEvents(state, derived.map((p) => gameEvent(state, p.type, p.payload)));
    expect(state.quests.get(questId)!.status).toBe("completed");
  });

  it("kill 事件型：目标死亡事件累计即完成", () => {
    const world = weeklyWorld();
    const npc = world.npcs![0];
    const { state, questId } = stateWithWeeklyQuest(
      world,
      { objectiveId: "d1", description: "击败目标", type: "kill", targetId: npc.id, required: 1 },
      { experience: 60 },
    );

    const derived = deriveQuestEvents(state, [gameEvent(state, "CHARACTER_DIED", { characterId: npc.id, cause: "测试" })]);
    expect(derived.map((e) => e.type)).toContain("QUEST_COMPLETED");
    applyEvents(state, derived.map((p) => gameEvent(state, p.type, p.payload)));
    expect(state.quests.get(questId)!.status).toBe("completed");
  });

  it("目标未达成时不完成；questDefinitionOf 回退到内联定义快照", () => {
    const world = weeklyWorld();
    const loc = world.locations.find((l) => l.name === "旧灯塔")!;
    const { state, questId } = stateWithWeeklyQuest(
      world,
      { objectiveId: "d1", description: `前往「${loc.name}」`, type: "reach", targetId: loc.id, required: 1 },
      { experience: 30 },
    );
    const quest = state.quests.get(questId)!;
    // 周任务不在 world.quests 中：定义查找必须回退 weeklyDefinition
    expect(world.quests.some((q) => q.id === questId)).toBe(false);
    expect(questDefinitionOf(state, quest)?.id).toBe(questId);

    const derived = deriveQuestEvents(state, []); // 玩家不在目标地点
    expect(derived.some((e) => e.type === "QUEST_COMPLETED")).toBe(false);
  });

  it("周任务不被 checkQuestTimeouts 误伤（无 timeoutTurns）", () => {
    const world = weeklyWorld();
    const loc = world.locations[0];
    const { state } = stateWithWeeklyQuest(
      world,
      { objectiveId: "d1", description: `前往「${loc.name}」`, type: "reach", targetId: loc.id, required: 1 },
      { experience: 30 },
    );
    state.turnCount = 500; // 远超任何常规任务时限
    expect(checkQuestTimeouts(state)).toEqual([]);

    // 周任务即使携带旧版错误计时字段，也只按世界时间过期，不受探索行动时限影响。
    const def = state.quests.get([...state.quests.keys()][0])!.weeklyDefinition as QuestDefinition;
    def.timeoutTurns = 10;
    const quest = [...state.quests.values()][0];
    quest.acceptedAtTurn = 1;
    quest.expiresAtTurn = 11;
    expect(checkQuestTimeouts(state)).toEqual([]);
  });
});
