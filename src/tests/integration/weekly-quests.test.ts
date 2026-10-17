/**
 * 周任务集成：① 开局补刷（首个 submit 后当周任务存在）② 跨周刷新与作废（不含 QUEST_FAILED）
 * ③ 奖励发放载荷 ④ 结局触发（questCount 条件 + endingInfluences 加权）
 * ⑤ 确定性重放一致（同 world 双跑 + serialize→deserialize→续玩）
 * ⑥ 老存档兼容（缺 weekly 字段的 SerializedGameState 恢复续玩 + 首个 submit 补刷）。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { deserializeState, serializeState } from "@/modules/engine/game-state";
import { EventStore } from "@/modules/engine/event-store";
import {
  advanceWorldDays,
  normalizeForCompare,
  resetDatabase,
  startTemplateWorld,
  weeklyQuestsOf,
} from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { checksumOf } from "@/db/checksum";
import { uuid } from "@/db/uuid";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { MINUTES_PER_DAY } from "@/modules/engine/time-engine";
import { createDefaultWeeklyQuestRules } from "@/modules/world/world-schema";
import type { GameEvent, QuestState, SerializedGameState, WeeklyQuestTemplate, WorldDefinition } from "@/types";

const WEEK_MINUTES = 7 * MINUTES_PER_DAY;

/** 收集治疗药水的周任务模板（玩家默认没有药水 → 不会意外自动完成） */
function collectTemplate(id: string, overrides: Partial<WeeklyQuestTemplate> = {}): WeeklyQuestTemplate {
  return {
    id,
    title: `周任务·${id}`,
    description: "收集雾中补给",
    objectives: [{ objectiveId: "o1", description: "收集 2 个「治疗药水」", type: "collect", targetId: "#potion", required: 2 }],
    rewards: { experience: 40, currencies: { "#gold": 25 } },
    ...overrides,
  };
}

/** 周任务测试世界：显式开启周任务并配置候选池（helpers 的 testWorld 默认关闭周任务） */
function weeklyWorld(options: { questsPerWeek?: number; pool?: WeeklyQuestTemplate[] } = {}): WorldDefinition {
  const world = buildGrayHarborWorld();
  const potion = world.items.find((i) => i.name === "治疗药水")!;
  const gold = world.currencies[0].id;
  world.weeklyQuestPool = (options.pool ?? [collectTemplate("t1"), collectTemplate("t2")]).map((tpl) => ({
    ...tpl,
    objectives: tpl.objectives.map((o) => ({ ...o, targetId: o.targetId === "#potion" ? potion.id : o.targetId })),
    rewards: {
      ...tpl.rewards,
      currencies: Object.fromEntries(
        Object.entries(tpl.rewards.currencies ?? {}).map(([k, v]) => [k === "#gold" ? gold : k, v]),
      ),
    },
  }));
  world.ruleset.time.weekly = {
    ...createDefaultWeeklyQuestRules(),
    questsPerWeek: options.questsPerWeek ?? 2,
  };
  return world;
}

/** 固定行动序列（无随机源：休息/移动/交谈/给予物品；路线沿既有连接） */
function scriptedActions(world: WorldDefinition): Array<{ type: string; targetIds?: string[]; parameters: Record<string, unknown> }> {
  const harbor = world.locations.find((l) => l.name === "灰鸦港")!;
  const dock = world.locations.find((l) => l.name === "港口码头")!;
  const lighthouse = world.locations.find((l) => l.name === "旧灯塔")!;
  const npc = world.npcs!.find((n) => n.locationId === dock.id)!;
  const potion = world.items.find((i) => i.name === "治疗药水")!;
  return [
    { type: "rest", parameters: { hours: 1 } }, // 首个 submit：补刷当周任务
    { type: "move", parameters: { toLocationId: dock.id } },
    { type: "talk", targetIds: [npc.id], parameters: { topic: "雾中的失踪者" } },
    { type: "grant_item", parameters: { itemId: potion.id, quantity: 2, reason: "灯塔补给" } }, // 可能完成周任务（确定性）
    { type: "rest", parameters: { hours: 3 } },
    { type: "move", parameters: { toLocationId: lighthouse.id } }, // 港口码头 → 旧灯塔
    { type: "rest", parameters: { hours: 2 } },
  ];
}

interface RunCapture {
  events: GameEvent[];
  serialized: SerializedGameState;
}

/**
 * 跑一遍固定行动序列并采集事件与终态。
 * reloadAfter > 0 时：跑完前 N 个行动后写快照并 GameRuntime.load
 * （走 serializeState → deserializeState 恢复路径）再续跑剩余行动。
 */
async function captureRun(world: WorldDefinition, reloadAfter = 0): Promise<RunCapture> {
  await worldsRepository.put(world);
  let runtime = await GameRuntime.startNewGame(world, {
    name: "艾伦",
    startLocationId: world.locations.find((l) => l.name === "灰鸦港")!.id,
    startingGold: 50,
  });
  const actions = scriptedActions(world);
  const events: GameEvent[] = [];
  for (let i = 0; i < actions.length; i++) {
    if (reloadAfter > 0 && i === reloadAfter) {
      const serialized = runtime.serialize();
      const stored = await new EventStore(world.id, runtime.timelineId).loadAll();
      const maxSeq = stored.reduce((max, e) => Math.max(max, e.seq), 0);
      await snapshotsRepository.put({
        id: `snap-${uuid()}`,
        worldId: world.id,
        timelineId: runtime.timelineId,
        seq: maxSeq,
        turnCount: runtime.getState().turnCount,
        rulesetVersion: runtime.getState().rulesetVersion,
        memoryIndexVersion: 0,
        state: serialized,
        checksum: await checksumOf(serialized),
        createdAt: Date.now(),
        trigger: "manual",
      });
      runtime = (await GameRuntime.load(world.id, runtime.timelineId))!;
    }
    const step = actions[i];
    const result = await runtime.submit({
      type: step.type,
      actorId: runtime.getPlayer()!.id,
      targetIds: step.targetIds ?? [],
      parameters: step.parameters,
    });
    events.push(...result.events);
  }
  return { events, serialized: serializeState(runtime.getState()) };
}

describe("周任务集成", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("① 开局补刷：首个 submit 后当周任务存在，weekIndex/expiresAtWorldTime 正确", async () => {
    const world = weeklyWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;

    // 开局（spawnCharacter）不派生：任务在首个 submit 补刷
    expect(weeklyQuestsOf(runtime.getState())).toHaveLength(0);

    const result = await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    const state = runtime.getState();
    const quests = weeklyQuestsOf(state);
    expect(quests).toHaveLength(2);
    for (const quest of quests) {
      expect(quest.status).toBe("active"); // 生成即 active
      expect(quest.weekIndex).toBe(0);
      expect(quest.expiresAtWorldTime).toBe(WEEK_MINUTES);
      expect(quest.weeklyDefinition).toBeDefined(); // 定义快照内联
    }
    expect(state.weeklyWeekIndex).toBe(0);

    // 事件序列：逐条 ASSIGNED（载荷内联定义）+ 收尾 ROLLED
    const types = result.events.map((e) => e.type);
    expect(types.filter((t) => t === "WEEKLY_QUEST_ASSIGNED")).toHaveLength(2);
    expect(types).toContain("WEEKLY_QUESTS_ROLLED");
    const rolled = result.events.find((e) => e.type === "WEEKLY_QUESTS_ROLLED")!;
    expect(rolled.payload.weekIndex).toBe(0);
    expect(rolled.payload.expiresAtWorldTime).toBe(WEEK_MINUTES);
    expect((rolled.payload.questIds as string[]).sort()).toEqual(quests.map((q) => q.id).sort());
  });

  it("② 跨周刷新与作废：旧任务 abandoned + 注记、新周任务生成、事件序列不含 QUEST_FAILED", async () => {
    const world = weeklyWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const first = await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    const week0Ids = weeklyQuestsOf(runtime.getState()).map((q) => q.id);
    expect(week0Ids).toHaveLength(2);

    // 推进 8 个游戏日（> 7 天），途中跨过周界
    const travelEvents = await advanceWorldDays(runtime, 8);
    const allEvents = [...first.events, ...travelEvents];

    // 旧任务全部作废，且带固定注记（作废不惩罚）
    for (const id of week0Ids) {
      const quest = runtime.getState().quests.get(id)!;
      expect(quest.status).toBe("abandoned");
      expect(
        quest.history.some((h) => h.to === "abandoned" && h.note === "weekly_expired｜周任务到期作废（不惩罚）"),
      ).toBe(true);
    }
    // 新周任务生成（只为当前周）
    const week1 = weeklyQuestsOf(runtime.getState()).filter((q) => q.weekIndex === 1);
    expect(week1).toHaveLength(2);
    expect(week1.every((q) => q.status === "active")).toBe(true);
    expect(week1.every((q) => q.expiresAtWorldTime === 2 * WEEK_MINUTES)).toBe(true);
    // 事件序列：2 条 EXPIRED，且不含任何 QUEST_FAILED（作废不惩罚）
    expect(allEvents.filter((e) => e.type === "WEEKLY_QUEST_EXPIRED")).toHaveLength(2);
    expect(allEvents.some((e) => e.type === "QUEST_FAILED")).toBe(false);
    expect(allEvents.some((e) => e.type === "WEEKLY_QUEST_ASSIGNED")).toBe(true);
  });

  it("③ 奖励发放：完成周任务产出 QUEST_COMPLETED 与奖励事件载荷", async () => {
    const world = weeklyWorld({ questsPerWeek: 1, pool: [collectTemplate("t-reward")] });
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });

    const quest = weeklyQuestsOf(runtime.getState())[0];
    const gold = world.currencies[0].id;
    const potion = world.items.find((i) => i.name === "治疗药水")!;

    const result = await runtime.submit({
      type: "grant_item",
      actorId: playerId,
      parameters: { itemId: potion.id, quantity: 2, reason: "雾中拾获" },
    });
    const types = result.events.map((e) => e.type);
    expect(types).toContain("QUEST_OBJECTIVE_PROGRESS");
    expect(types).toContain("QUEST_COMPLETED");

    const exp = result.events.find((e) => e.type === "EXPERIENCE_GAINED")!;
    expect(exp.payload).toMatchObject({ characterId: playerId, amount: 40 });
    const goldEvent = result.events.find((e) => e.type === "GOLD_CHANGED")!;
    expect(goldEvent.payload).toMatchObject({ currencyId: gold, delta: 25, reason: `任务奖励：${quest.title}` });
    expect(runtime.getState().quests.get(quest.id)!.status).toBe("completed");
  });

  it("④ 结局触发：questCount 条件 + endingInfluences 加权选出高影响结局", async () => {
    const world = weeklyWorld({ questsPerWeek: 2, pool: [collectTemplate("t-a"), collectTemplate("t-b")] });
    // 两个候选同时满足；周任务完成的影响都指向 ending-fog → 加权选择 ending-fog
    for (const tpl of world.weeklyQuestPool!) tpl.endingInfluences = ["ending-fog"];
    world.ruleset.endingConditions = [
      { endingId: "ending-dawn", conditions: [{ kind: "questCount", questType: "weekly", status: "completed", op: ">=", value: 1 }] },
      { endingId: "ending-fog", conditions: [{ kind: "questCount", questType: "weekly", status: "completed", op: ">=", value: 1 }] },
    ];
    world.ruleset.endingSelection = "influence_weighted";

    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }); // 补刷
    expect(runtime.getState().currentEndingId).toBeUndefined();

    const potion = world.items.find((i) => i.name === "治疗药水")!;
    const result = await runtime.submit({
      type: "grant_item",
      actorId: playerId,
      parameters: { itemId: potion.id, quantity: 2, reason: "雾中拾获" },
    });
    const ending = result.events.find((e) => e.type === "ENDING_TRIGGERED");
    expect(ending).toBeDefined();
    expect(ending!.payload.endingId).toBe("ending-fog"); // 加权 2×1 分 > 0 分
    expect(runtime.getState().currentEndingId).toBe("ending-fog");

    // 幂等：已触发后不再重复
    const again = await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    expect(again.events.some((e) => e.type === "ENDING_TRIGGERED")).toBe(false);
  });

  it("⑤ 确定性重放一致：同 world 双跑一致；serialize→deserialize→续玩与不间断运行一致", async () => {
    const world = weeklyWorld();
    const runA = await captureRun(world);
    await resetDatabase();
    const runB = await captureRun(world);
    // 同 world + 相同行动序列 → 事件类型/载荷（除 uuid/墙钟）与终态完全一致
    expect(normalizeForCompare(runB.events)).toEqual(normalizeForCompare(runA.events));
    expect(normalizeForCompare(runB.serialized)).toEqual(normalizeForCompare(runA.serialized));

    await resetDatabase();
    // 中途 serialize → 写快照 → GameRuntime.load（deserializeState 恢复）→ 续玩，与不间断运行一致
    const runC = await captureRun(world, 3);
    expect(normalizeForCompare(runC.events)).toEqual(normalizeForCompare(runA.events));
    expect(normalizeForCompare(runC.serialized)).toEqual(normalizeForCompare(runA.serialized));
  });

  it("⑥ 老存档兼容：缺 weekly 字段的存档可恢复续玩，首个 submit 补刷", async () => {
    const world = weeklyWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });

    // 手工构造老存档：无 weeklyWeekIndex、无周任务、老 QuestState 无周任务字段
    const oldSerialized = runtime.serialize();
    delete (oldSerialized as { weeklyWeekIndex?: number }).weeklyWeekIndex;
    oldSerialized.quests = oldSerialized.quests
      .filter((q) => q.type !== "weekly")
      .map((q: QuestState) => {
        const legacy = { ...q };
        delete legacy.weekIndex;
        delete legacy.expiresAtWorldTime;
        delete legacy.weeklyDefinition;
        return legacy;
      });
    expect(oldSerialized.quests.some((q) => q.type === "weekly")).toBe(false);

    // deserializeState 天然兼容（全部新字段可选）
    const restored = deserializeState(oldSerialized, world, runtime.timelineId);
    expect(restored.weeklyWeekIndex).toBeUndefined();
    expect(weeklyQuestsOf(restored)).toHaveLength(0);

    // 以老存档作为快照进入 GameRuntime.load，续玩正常
    const stored = await new EventStore(world.id, runtime.timelineId).loadAll();
    const maxSeq = stored.reduce((max, e) => Math.max(max, e.seq), 0);
    await snapshotsRepository.put({
      id: `snap-old-${uuid()}`,
      worldId: world.id,
      timelineId: runtime.timelineId,
      seq: maxSeq,
      turnCount: runtime.getState().turnCount,
      rulesetVersion: runtime.getState().rulesetVersion,
      memoryIndexVersion: 0,
      state: oldSerialized,
      checksum: await checksumOf(oldSerialized),
      createdAt: Date.now(),
      trigger: "manual",
    });
    const reloaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(reloaded.getState().weeklyWeekIndex).toBeUndefined();
    expect(weeklyQuestsOf(reloaded.getState())).toHaveLength(0);

    // 首个 submit 补刷：当周任务重新生成
    const result = await reloaded.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    expect(result.committed).toBe(true);
    const quests = weeklyQuestsOf(reloaded.getState());
    expect(quests).toHaveLength(2);
    expect(quests.every((q) => q.weekIndex === 0 && q.status === "active")).toBe(true);
    expect(quests.every((q) => q.expiresAtWorldTime === WEEK_MINUTES)).toBe(true);
    expect(reloaded.getState().weeklyWeekIndex).toBe(0);
  });
});
