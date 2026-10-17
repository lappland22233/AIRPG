/**
 * 周任务引擎单测：FNV-1a/weekSeed 稳定性、weekIndexAt/expiresAtWorldTimeOf 边界、
 * 模板池抽取与派生兜底的确定性、奖励公式、deriveWeeklyEvents 的幂等与多周跳变语义。
 * 全部用例不依赖数据库：createEmptyState + 事件归约构造状态。
 */

import { describe, expect, it } from "vitest";
import {
  buildWeeklyQuests,
  deriveWeeklyEvents,
  expiresAtWorldTimeOf,
  fnv1a32,
  weekIndexAt,
  weekSeed,
  weeklyRulesOf,
} from "@/modules/engine/weekly-quest-engine";
import { applyEvents, createEmptyState, type GameState } from "@/modules/engine/game-state";
import { MINUTES_PER_DAY } from "@/modules/engine/time-engine";
import { createDefaultWeeklyQuestRules } from "@/modules/world/world-schema";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import { uuid } from "@/db/uuid";
import type { GameEvent, ProposedEvent, QuestDefinition, WeeklyQuestTemplate, WorldDefinition } from "@/types";

/** 把 ProposedEvent 包装为 GameEvent 并归约进状态（模拟回合管道的派生落地） */
function applyProposed(state: GameState, proposed: ProposedEvent[]): GameEvent[] {
  const events: GameEvent[] = proposed.map((p, i) => ({
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-test",
    seq: i + 1,
    type: p.type,
    actorId: p.actorId,
    targetIds: p.targetIds ?? [],
    payload: p.payload,
    occurredAt: state.worldTime,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: p.importance,
  }));
  applyEvents(state, events);
  return events;
}

/** 开启周任务的世界（testWorld 默认关闭周任务） */
function weeklyWorld(): WorldDefinition {
  const world = testWorld();
  world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules() };
  return world;
}

function poolTemplate(id: string, overrides: Partial<WeeklyQuestTemplate> = {}): WeeklyQuestTemplate {
  return {
    id,
    title: `模板 ${id}`,
    description: `模板 ${id} 的描述`,
    objectives: [{ objectiveId: "o1", description: "收集补给", type: "collect", targetId: "item-x", required: 2 }],
    rewards: { experience: 40, currencies: { gold: 25 } },
    ...overrides,
  };
}

/** 从生成的 questId 中还原模板 id（`weekly:${weekIndex}:${slot}:${template.id}`） */
function templateIdOf(quest: QuestDefinition): string {
  return quest.id.split(":").slice(3).join(":");
}

describe("周任务引擎：哈希与周序号", () => {
  it("fnv1a32 是纯整数稳定哈希（标准 FNV-1a 32 向量）", () => {
    // 标准 FNV-1a 32 位测试向量，锁定实现未被改动
    expect(fnv1a32("a")).toBe(3826002220); // 0xe40c292c
    expect(fnv1a32("foobar")).toBe(3214735720); // 0xbf9cf968
    // 稳定性：同输入恒同输出；输出为 [0, 2^32) 的整数
    expect(fnv1a32("灰鸦港#0#1#tpl")).toBe(fnv1a32("灰鸦港#0#1#tpl"));
    const h = fnv1a32("灰鸦港#0#1#tpl");
    expect(Number.isInteger(h)).toBe(true);
    expect(h).toBeGreaterThanOrEqual(0);
    expect(h).toBeLessThan(2 ** 32);
    // 不同输入（大概率）不同输出
    expect(fnv1a32("world-a#0#0#tpl")).not.toBe(fnv1a32("world-a#0#1#tpl"));
    expect(fnv1a32("world-a#0#0#tpl")).not.toBe(fnv1a32("world-a#1#0#tpl"));
  });

  it("weekSeed 由 worldId/weekIndex/slot/salt 决定，稳定且随盐分化", () => {
    expect(weekSeed("w1", 3, 2, "tpl")).toBe(fnv1a32("w1#3#2#tpl"));
    expect(weekSeed("w1", 3, 2, "tpl")).toBe(weekSeed("w1", 3, 2, "tpl"));
    expect(weekSeed("w1", 3, 2, "tpl")).not.toBe(weekSeed("w1", 3, 2, "kind"));
    expect(weekSeed("w1", 3, 2, "tpl")).not.toBe(weekSeed("w1", 4, 2, "tpl"));
  });

  it("weekIndexAt 边界：纪元当刻为 0、恰好周界归下周、负值钳制、periodDays 可配", () => {
    const world = weeklyWorld();
    world.ruleset.time.startWorldTime = 100;
    const weekMinutes = 7 * MINUTES_PER_DAY;

    expect(weekIndexAt(world, 100)).toBe(0); // 纪元当刻
    expect(weekIndexAt(world, 100 + weekMinutes - 1)).toBe(0); // 周内最后一分钟
    expect(weekIndexAt(world, 100 + weekMinutes)).toBe(1); // 恰好周界归下周
    expect(weekIndexAt(world, 100 + 2 * weekMinutes + 5)).toBe(2);
    expect(weekIndexAt(world, 99)).toBe(0); // 早于纪元的负值钳制为 0

    // periodDays 可配
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), periodDays: 3 };
    expect(weekIndexAt(world, 100 + 3 * MINUTES_PER_DAY)).toBe(1);
    expect(weekIndexAt(world, 100 + 3 * MINUTES_PER_DAY - 1)).toBe(0);
  });

  it("expiresAtWorldTimeOf = 纪元 +（weekIndex+1）× 周分钟数", () => {
    const world = weeklyWorld();
    world.ruleset.time.startWorldTime = 100;
    expect(expiresAtWorldTimeOf(world, 0)).toBe(100 + 7 * MINUTES_PER_DAY);
    expect(expiresAtWorldTimeOf(world, 2)).toBe(100 + 3 * 7 * MINUTES_PER_DAY);
  });

  it("weeklyRulesOf：老世界无 time.weekly 也能跑（缺省补全）", () => {
    const world = weeklyWorld();
    delete world.ruleset.time.weekly;
    const rules = weeklyRulesOf(world);
    expect(rules).toEqual(createDefaultWeeklyQuestRules());
    expect(rules.enabled).toBe(true);
    // 部分字段缺失时按字段补全
    world.ruleset.time.weekly = { enabled: false } as never;
    expect(weeklyRulesOf(world).enabled).toBe(false);
    expect(weeklyRulesOf(world).periodDays).toBe(7);
  });
});

describe("周任务引擎：模板池抽取", () => {
  it("抽取确定性：同 world + weekIndex 两次深相等，跨周也可复现", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [poolTemplate("t1"), poolTemplate("t2"), poolTemplate("t3"), poolTemplate("t4")];

    const w2a = buildWeeklyQuests(world, 2);
    const w2b = buildWeeklyQuests(world, 2);
    expect(w2a).toEqual(w2b);
    expect(w2a.length).toBe(3);

    const w3a = buildWeeklyQuests(world, 3);
    const w3b = buildWeeklyQuests(world, 3);
    expect(w3a).toEqual(w3b);
  });

  it("抽取互不重复；池 < K 时裁剪为 M 条且不重复", () => {
    const world = weeklyWorld();
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 3 };
    world.weeklyQuestPool = [poolTemplate("t1"), poolTemplate("t2"), poolTemplate("t3"), poolTemplate("t4"), poolTemplate("t5")];
    for (let week = 0; week < 6; week++) {
      const quests = buildWeeklyQuests(world, week);
      const ids = quests.map(templateIdOf);
      expect(quests.length).toBe(3);
      expect(new Set(ids).size).toBe(3);
    }

    // 池 2 条 < K 5：只取 2 条不重复
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 5 };
    world.weeklyQuestPool = [poolTemplate("only-a"), poolTemplate("only-b")];
    const quests = buildWeeklyQuests(world, 0);
    expect(quests.length).toBe(2);
    expect(new Set(quests.map(templateIdOf)).size).toBe(2);
  });

  it("生成定义符合契约：id 锚定模板、type weekly、成功条件非空、不设 timeoutTurns", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [
      poolTemplate("t1", {
        stages: [{ stageIndex: 0, title: "阶段一", description: "d", objectives: [{ objectiveId: "s1", description: "x", type: "talk", required: 1 }] }],
        successConditions: [{ kind: "questStatus", questId: "whatever", status: "completed" }],
        relatedCharacters: ["npc-1"],
        relatedLocations: ["loc-1"],
        endingInfluences: ["ending-dawn"],
      }),
    ];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 1 };
    const [quest] = buildWeeklyQuests(world, 0);

    expect(quest.id).toBe(`weekly:0:0:t1`);
    expect(quest.type).toBe("weekly");
    expect(quest.prerequisites).toEqual([]);
    expect(quest.repeatable).toBe(false);
    expect(quest.stages).toEqual(world.weeklyQuestPool![0].stages);
    expect(quest.objectives).toEqual(world.weeklyQuestPool![0].objectives);
    expect(quest.successConditions).toEqual([{ kind: "questStatus", questId: "whatever", status: "completed" }]);
    expect(quest.failureConditions).toEqual([]);
    expect(quest.timeoutTurns).toBeUndefined();
    expect(quest.rewards).toEqual(world.weeklyQuestPool![0].rewards);
    expect(quest.relatedCharacters).toEqual(["npc-1"]);
    expect(quest.relatedLocations).toEqual(["loc-1"]);
    expect(quest.endingInfluences).toEqual(["ending-dawn"]);
  });

  it("模板省略/留空 successConditions 时补默认条件（硬约束：绝不留空）", () => {
    const world = weeklyWorld();
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 1 };

    world.weeklyQuestPool = [poolTemplate("omit")];
    const [omit] = buildWeeklyQuests(world, 0);
    expect(omit.successConditions).toEqual([{ kind: "questObjectivesCompleted", questId: omit.id }]);

    world.weeklyQuestPool = [poolTemplate("empty", { successConditions: [] })];
    const [empty] = buildWeeklyQuests(world, 0);
    expect(empty.successConditions.length).toBeGreaterThan(0);
  });
});

describe("周任务引擎：派生兜底", () => {
  it("目标指向真实实体、奖励公式确定、成功条件非空", () => {
    const world = weeklyWorld();
    delete world.weeklyQuestPool;
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 3 };

    const locationIds = new Set(world.locations.map((l) => l.id));
    const npcIds = new Set((world.npcs ?? []).map((n) => n.id));
    const itemIds = new Set(world.items.map((i) => i.id));
    const endingIds = new Set(world.endings.map((e) => e.id));
    const gold = world.currencies[0].id;
    const seenKinds = new Set<string>();

    for (let week = 0; week < 12; week++) {
      const quests = buildWeeklyQuests(world, week);
      expect(quests.length).toBe(3);
      for (const quest of quests) {
        expect(quest.id).toBe(`weekly:${week}:${quest.id.split(":")[2]}:derived`);
        expect(quest.type).toBe("weekly");
        expect(quest.successConditions.length).toBeGreaterThan(0);
        expect(quest.failureConditions).toEqual([]);
        expect(quest.timeoutTurns).toBeUndefined();
        expect(quest.objectives.length).toBe(1);

        const objective = quest.objectives[0];
        expect(objective.objectiveId).toBe("d1");
        seenKinds.add(objective.type);
        let bonus = 0;
        if (objective.type === "reach") {
          expect(locationIds.has(objective.targetId!)).toBe(true);
          const loc = world.locations.find((l) => l.id === objective.targetId)!;
          expect(quest.rewards.experience).toBe(30 + 5 * loc.dangerLevel);
          bonus = loc.dangerLevel;
        } else if (objective.type === "talk") {
          expect(npcIds.has(objective.targetId!)).toBe(true);
          expect(quest.rewards.experience).toBe(20);
          bonus = 0;
        } else {
          expect(objective.type).toBe("collect");
          expect(itemIds.has(objective.targetId!)).toBe(true);
          expect(objective.required).toBeGreaterThanOrEqual(1);
          expect(objective.required).toBeLessThanOrEqual(3);
          expect(quest.rewards.experience).toBe(20 + 15 * objective.required);
          bonus = objective.required;
        }
        expect(quest.rewards.currencies).toEqual({ [gold]: 10 + 5 * bonus });
        // 派生任务默认参与结局加权：指向真实结局
        expect(quest.endingInfluences!.length).toBe(1);
        expect(endingIds.has(quest.endingInfluences![0])).toBe(true);
      }
    }
    // 候选表覆盖三种 kind
    expect(seenKinds).toEqual(new Set(["reach", "talk", "collect"]));
  });

  it("无 NPC 世界退化为 reach/collect；无货币世界不给货币", () => {
    const world = weeklyWorld();
    delete world.weeklyQuestPool;
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 3 };
    world.npcs = [];
    world.currencies = [];

    for (let week = 0; week < 8; week++) {
      for (const quest of buildWeeklyQuests(world, week)) {
        expect(["reach", "collect"]).toContain(quest.objectives[0].type);
        expect(quest.rewards.currencies ?? {}).toEqual({});
      }
    }
  });

  it("derivedEndingInfluence 为 false 时 endingInfluences 为空", () => {
    const world = weeklyWorld();
    delete world.weeklyQuestPool;
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 3, derivedEndingInfluence: false };
    for (const quest of buildWeeklyQuests(world, 0)) {
      expect(quest.endingInfluences).toEqual([]);
    }
  });

  it("池空且 autoDeriveWhenPoolEmpty 为 false 时不生成", () => {
    const world = weeklyWorld();
    delete world.weeklyQuestPool;
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 3, autoDeriveWhenPoolEmpty: false };
    expect(buildWeeklyQuests(world, 0)).toEqual([]);
  });
});

describe("周任务引擎：deriveWeeklyEvents", () => {
  it("幂等：首次刷新产出完整事件序列，应用后二次调用返回空", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [poolTemplate("t1"), poolTemplate("t2")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 2 };
    const state = createEmptyState(world, "main");

    const first = deriveWeeklyEvents(state);
    const rolled = first.find((e) => e.type === "WEEKLY_QUESTS_ROLLED");
    expect(rolled).toBeDefined();
    expect(rolled!.payload.weekIndex).toBe(0);
    expect(rolled!.payload.fromWeekIndex).toBe(0);
    expect(rolled!.payload.expiresAtWorldTime).toBe(7 * MINUTES_PER_DAY);
    expect(first.filter((e) => e.type === "WEEKLY_QUEST_ASSIGNED")).toHaveLength(2);
    expect(first.every((e) => e.type !== "WEEKLY_QUEST_EXPIRED")).toBe(true);

    applyProposed(state, first);
    expect(state.weeklyWeekIndex).toBe(0);
    // 幂等：二次调用返回空
    expect(deriveWeeklyEvents(state)).toEqual([]);
  });

  it("多周跳变：陈旧周任务全部作废，只为当前周生成", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [poolTemplate("t1"), poolTemplate("t2")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 2 };
    const state = createEmptyState(world, "main");

    applyProposed(state, deriveWeeklyEvents(state)); // 第 0 周
    const oldQuestIds = [...state.quests.keys()];
    expect(oldQuestIds).toHaveLength(2);

    // 一次长休息跨 3 周（第 20 天 → weekIndex = 2）
    state.worldTime = 20 * MINUTES_PER_DAY;
    const events = deriveWeeklyEvents(state);
    const expired = events.filter((e) => e.type === "WEEKLY_QUEST_EXPIRED");
    const assigned = events.filter((e) => e.type === "WEEKLY_QUEST_ASSIGNED");
    const rolled = events.find((e) => e.type === "WEEKLY_QUESTS_ROLLED")!;

    // 旧任务全部作废（中间周不补生成）
    expect(expired.map((e) => e.payload.questId).sort()).toEqual([...oldQuestIds].sort());
    expect(expired.every((e) => e.payload.reason === "week_advanced")).toBe(true);
    // 只为 cur 周生成
    expect(assigned).toHaveLength(2);
    expect(assigned.every((e) => e.payload.weekIndex === 2)).toBe(true);
    expect(assigned.every((e) => e.payload.expiresAtWorldTime === expiresAtWorldTimeOf(world, 2))).toBe(true);
    expect(rolled.payload.weekIndex).toBe(2);
    expect(rolled.payload.fromWeekIndex).toBe(0);
    expect((rolled.payload.questIds as string[]).length).toBe(2);
    expect((rolled.payload.expiredIds as string[]).sort()).toEqual([...oldQuestIds].sort());
    // 事件序列不含惩罚事件
    expect(events.some((e) => e.type === "QUEST_FAILED")).toBe(false);
  });

  it("completed 的周任务不作废（只作废 active）", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [poolTemplate("t1"), poolTemplate("t2")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 2 };
    const state = createEmptyState(world, "main");
    applyProposed(state, deriveWeeklyEvents(state));

    const [doneId, activeId] = [...state.quests.keys()];
    applyProposed(state, [
      { type: "QUEST_COMPLETED", payload: { questId: doneId }, reason: "测试完成", importance: "S" },
    ]);

    state.worldTime = 10 * MINUTES_PER_DAY;
    const expired = deriveWeeklyEvents(state).filter((e) => e.type === "WEEKLY_QUEST_EXPIRED");
    expect(expired.map((e) => e.payload.questId)).toEqual([activeId]);
    expect(state.quests.get(doneId)!.status).toBe("completed");
  });

  it("weekly.enabled 为 false 时恒返回空", () => {
    const world = weeklyWorld();
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), enabled: false };
    const state = createEmptyState(world, "main");
    expect(deriveWeeklyEvents(state)).toEqual([]);
    state.worldTime = 30 * MINUTES_PER_DAY;
    expect(deriveWeeklyEvents(state)).toEqual([]);
  });

  it("生成的定义快照内联进事件载荷（不依赖 world.quests）", () => {
    const world = weeklyWorld();
    world.weeklyQuestPool = [poolTemplate("t1")];
    world.ruleset.time.weekly = { ...createDefaultWeeklyQuestRules(), questsPerWeek: 1 };
    const state = createEmptyState(world, "main");
    const assigned = deriveWeeklyEvents(state).find((e) => e.type === "WEEKLY_QUEST_ASSIGNED")!;
    const definition = assigned.payload.definition as QuestDefinition;
    // 快照恢复后 world 取自 worldsRepository，运行时注入的定义会丢失 → 定义必须随事件载荷固化
    expect(definition.id).toBe(assigned.payload.questId);
    expect(definition.type).toBe("weekly");
    expect(definition.objectives.length).toBeGreaterThan(0);
    expect(state.world.quests.some((q) => q.id === definition.id)).toBe(false);
  });
});
