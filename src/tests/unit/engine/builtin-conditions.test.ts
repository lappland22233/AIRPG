/**
 * 内建条件包：世界声明的 custom 条件必须有求值器，且能真正推进剧情。
 * 这些用例是「测试不得自行补钩子」的回归守卫：内置模板必须在生产语义下可通关。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { evaluateCondition } from "@/modules/engine/quest-engine";
import { findUnregisteredConditions } from "@/modules/engine/builtin-conditions";
import { buildExpiredQuestEvents } from "@/modules/engine/quest-deadline";
import { applyEvents } from "@/modules/engine/game-state";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { buildNeonAbyssWorld } from "@/modules/world/templates/neon-abyss";
import { BUILTIN_TEMPLATES } from "@/modules/world/world-templates";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import { uuid } from "@/db/uuid";
import type { GameState } from "@/modules/engine/game-state";
import type { RuleCondition } from "@/types";

function customCondition(conditionId: string): RuleCondition {
  return { kind: "custom", conditionId, params: {} };
}

describe("内建自定义条件包", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("灰鸦港主线：不依赖任何人工注册即可完成并结算奖励", async () => {
    const world = buildGrayHarborWorld();
    // 关闭周任务：本用例断言精确奖励金额，派生周任务的奖励会造成扰动（周任务另有专项用例）
    if (world.ruleset.time.weekly) world.ruleset.time.weekly.enabled = false;
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const mainQuest = world.quests.find((q) => q.type === "main")!;
    const dock = world.locations.find((l) => l.name === "港口码头")!;
    const gold = world.currencies[0].id;

    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: dock.id } });
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: mainQuest.id } });
    await runtime.submit({
      type: "investigate",
      actorId: playerId,
      parameters: { questId: mainQuest.id, objectiveId: "find-missing", progress: 1 },
    });

    const quest = runtime.getState().quests.get(mainQuest.id)!;
    expect(quest.status).toBe("completed");
    expect(quest.history.some((h) => h.to === "completed")).toBe(true);
    expect(runtime.getPlayer()!.currencies[gold]).toBe(150);
  });

  it("支线交付：必须回到商会大厅才算送达", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const sideQuest = world.quests.find((q) => q.type === "side")!;
    const map = world.items.find((i) => i.name === "旧海图")!;
    const guild = world.locations.find((l) => l.name === "商会大厅")!;

    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: map.id, quantity: 1 } });
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: sideQuest.id } });
    expect(runtime.getState().quests.get(sideQuest.id)!.status).toBe("active");

    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: guild.id } });
    expect(runtime.getState().quests.get(sideQuest.id)!.status).toBe("completed");
  });

  it("结局条件：主线完成后回到灯塔才满足 lighthouse_relit", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const state = runtime.getState();
    const lighthouse = world.locations.find((l) => l.name === "旧灯塔")!;

    expect(evaluateCondition(customCondition("lighthouse_relit"), state)).toBe(false);
    state.quests.get(world.quests.find((q) => q.type === "main")!.id)!.status = "completed";
    expect(evaluateCondition(customCondition("lighthouse_relit"), state)).toBe(false);
    state.characters.get(playerId)!.locationId = lighthouse.id;
    expect(evaluateCondition(customCondition("lighthouse_relit"), state)).toBe(true);
  });

  it("失败条件：等待下一行动前的超时事件，最后一次行动后续仍可结算", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const state: GameState = runtime.getState();
    const mainQuest = world.quests.find((q) => q.type === "main")!;

    const quest = state.quests.get(mainQuest.id)!;
    quest.status = "active";
    quest.acceptedAtTurn = 10;
    quest.expiresAtTurn = 10 + mainQuest.timeoutTurns!;
    state.turnCount = quest.expiresAtTurn;
    expect(evaluateCondition(customCondition("missing_person_lost"), state)).toBe(false);
    const events = buildExpiredQuestEvents(state).map((event, index) => ({
      ...event,
      id: uuid(), timelineId: state.timelineId, turnId: "deadline", seq: index + 1,
      sourceActionId: "quest-deadline-test", rulesetVersion: 1, occurredAt: state.worldTime,
      targetIds: event.targetIds ?? [],
    }));
    applyEvents(state, events);
    expect(evaluateCondition(customCondition("missing_person_lost"), state)).toBe(true);
  });

  it("潮汐窗口：退潮由世界时间确定，可用 params 覆写", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const state = runtime.getState();

    state.worldTime = 0;
    expect(evaluateCondition(customCondition("low_tide"), state)).toBe(true);
    state.worldTime = 200;
    expect(evaluateCondition(customCondition("low_tide"), state)).toBe(false);
    state.worldTime = 720;
    expect(evaluateCondition(customCondition("low_tide"), state)).toBe(true);
    state.worldTime = 40;
    expect(
      evaluateCondition({ kind: "custom", conditionId: "low_tide", params: { windowMinutes: 10 } }, state),
    ).toBe(false);
  });

  it("通行条件：持有饰品位物品才放行（霓虹深渊企业塔）", async () => {
    const world = buildNeonAbyssWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const mask = world.items.find((i) => i.name === "伪装面具")!;

    expect(evaluateCondition(customCondition("has_access"), runtime.getState())).toBe(false);
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: mask.id, quantity: 1 } });
    expect(evaluateCondition(customCondition("has_access"), runtime.getState())).toBe(true);
  });

  it("所有内置模板声明的条件都已注册", () => {
    for (const template of BUILTIN_TEMPLATES) {
      expect(findUnregisteredConditions(template.build())).toEqual([]);
    }
  });

  it("未注册的自定义条件：启动时显式报错，不静默卡死", async () => {
    const world = buildGrayHarborWorld();
    world.quests.push({
      ...world.quests[0],
      id: uuid(),
      title: "测试任务",
      successConditions: [customCondition("no_evaluator_for_this")],
    });
    await expect(startTemplateWorld(world)).rejects.toThrow(/no_evaluator_for_this/);
    await expect(startTemplateWorld(world)).rejects.toThrow(/没有求值器/);
  });
});
