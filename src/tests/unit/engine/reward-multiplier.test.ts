/**
 * 任务奖励倍率单元测试。
 *
 * 覆盖：五档好感度倍率（交心 ×1.35 / 熟络 ×1.15 / 平常 ×1.0 / 疏远 ×0.85 / 冷淡 ×0.7）
 * 各自折算经验/货币/物品/声望、物品数量 max(1, ...) 不吞奖励、无发放者 ×1.0 不加成、
 * rewardGiverNpcId 优先于 relatedCharacters[0]、mult !== 1 时 reason 含加成/减成文案，
 * 且事件载荷不塞 multiplier/baseAmount（schema additionalProperties: false）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { applyEvent, type GameState } from "@/modules/engine/game-state";
import { rewardEvents } from "@/modules/engine/quest-engine";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { FAVORABILITY_TIERS } from "@/modules/relations/favorability";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, QuestDefinition, QuestRewards, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let npcId: string;
let otherNpcId: string;
let goldId: string;
let potionId: string;
let factionId: string;

/** 当前权威状态 */
function state(): GameState {
  return runtime.getState();
}

/** 把 NPC → 玩家 的好感度设到指定值（经 FAVORABILITY_CHANGED 归约落地） */
function setFavorability(npc: string, value: number): void {
  const event: GameEvent = {
    id: uuid(),
    timelineId: runtime.timelineId,
    turnId: "turn-test",
    seq: 1,
    type: "FAVORABILITY_CHANGED",
    targetIds: [],
    payload: { subjectId: npc, targetId: playerId, delta: value },
    occurredAt: state().worldTime,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: "A",
  };
  applyEvent(state(), event);
}

/** 基准奖励：经验 100 / 金币 20 / 药水 2 / 声望 20（各档倍率折算后都是整数） */
function baseRewards(): QuestRewards {
  return {
    experience: 100,
    currencies: { [goldId]: 20 },
    items: [{ itemId: potionId, quantity: 2 }],
    reputation: { [factionId]: 20 },
  };
}

/** 构造带奖励的任务定义（发放者按参数配置） */
function defWithRewards(opts: {
  rewardGiverNpcId?: string;
  relatedCharacters?: string[];
  rewards?: QuestRewards;
}): QuestDefinition {
  return {
    ...world.quests[0],
    id: "quest-multiplier-test",
    title: "倍率测试任务",
    rewards: opts.rewards ?? baseRewards(),
    relatedCharacters: opts.relatedCharacters ?? [],
    rewardGiverNpcId: opts.rewardGiverNpcId,
  };
}

/** 按事件类型取回奖励数值 */
function amountsOf(events: ReturnType<typeof rewardEvents>) {
  return {
    experience: events.find((e) => e.type === "EXPERIENCE_GAINED")!.payload.amount,
    gold: events.find((e) => e.type === "GOLD_CHANGED")!.payload.delta,
    items: events.find((e) => e.type === "ITEM_ACQUIRED")!.payload.quantity,
    reputation: events.find((e) => e.type === "FACTION_REPUTATION_CHANGED")!.payload.delta,
    reasons: events.map((e) => e.reason),
  };
}

describe("任务奖励倍率", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
    otherNpcId = world.npcs![1].id;
    goldId = world.currencies[0].id;
    potionId = world.items.find((i) => i.name === "治疗药水")!.id;
    factionId = world.factions[0].id;
  });

  // 五档倍率断言表：经验 100 / 金币 20 / 药水 2 / 声望 20 为基准
  const tierCases: Array<{
    label: string;
    favor: number;
    experience: number;
    gold: number;
    items: number;
    reputation: number;
  }> = [
    { label: "交心", favor: 80, experience: 135, gold: 27, items: 3, reputation: 27 },
    { label: "熟络", favor: 40, experience: 115, gold: 23, items: 2, reputation: 23 },
    { label: "平常", favor: 0, experience: 100, gold: 20, items: 2, reputation: 20 },
    { label: "疏远", favor: -40, experience: 85, gold: 17, items: 2, reputation: 17 },
    { label: "冷淡", favor: -80, experience: 70, gold: 14, items: 1, reputation: 14 },
  ];

  it.each(tierCases)("五档倍率：$label（好感 $favor）按档位倍率折算奖励", ({ favor, experience, gold, items, reputation }) => {
    setFavorability(npcId, favor);
    const def = defWithRewards({ rewardGiverNpcId: npcId });

    const amounts = amountsOf(rewardEvents(def, state(), playerId));
    expect(amounts.experience).toBe(experience);
    expect(amounts.gold).toBe(gold);
    expect(amounts.items).toBe(items);
    expect(amounts.reputation).toBe(reputation);
  });

  it("档位表与倍率定义核对：五档倍率来自 FAVORABILITY_TIERS", () => {
    expect(FAVORABILITY_TIERS.map((t) => t.rewardMultiplier)).toEqual([1.35, 1.15, 1, 0.85, 0.7]);
  });

  it("物品数量 max(1, ...)：最差档位（×0.7）也不吞掉 1 件奖励物品", () => {
    setFavorability(npcId, -80);
    const def = defWithRewards({
      rewardGiverNpcId: npcId,
      rewards: { items: [{ itemId: potionId, quantity: 1 }] },
    });

    const events = rewardEvents(def, state(), playerId);
    expect(events).toHaveLength(1);
    expect(events[0].payload.quantity).toBe(1);
  });

  it("无发放者 ×1.0：rewardGiverNpcId 与 relatedCharacters 均缺省时不加成不减成", () => {
    setFavorability(npcId, 80); // 即使有高好感，无发放者也不生效
    const def = defWithRewards({});

    const amounts = amountsOf(rewardEvents(def, state(), playerId));
    expect(amounts.experience).toBe(100);
    expect(amounts.gold).toBe(20);
    expect(amounts.items).toBe(2);
    expect(amounts.reputation).toBe(20);
    for (const reason of amounts.reasons) {
      expect(reason).not.toMatch(/好感/);
    }
  });

  it("发放者解析：rewardGiverNpcId 优先于 relatedCharacters[0]", () => {
    setFavorability(npcId, 80); // 显式发放者：交心 ×1.35
    setFavorability(otherNpcId, -80); // relatedCharacters[0]：冷淡 ×0.7（应被忽略）
    const def = defWithRewards({ rewardGiverNpcId: npcId, relatedCharacters: [otherNpcId] });

    const amounts = amountsOf(rewardEvents(def, state(), playerId));
    expect(amounts.experience).toBe(135);

    // 去掉显式发放者后回退 relatedCharacters[0] → ×0.7
    delete def.rewardGiverNpcId;
    const fallback = amountsOf(rewardEvents(def, state(), playerId));
    expect(fallback.experience).toBe(70);
  });

  it("mult !== 1 时 reason 追加好感加成/减成文案", () => {
    setFavorability(npcId, 80);
    const bonus = rewardEvents(defWithRewards({ rewardGiverNpcId: npcId }), state(), playerId);
    for (const event of bonus) {
      expect(event.reason).toContain("（好感加成 ×1.35）");
    }

    setFavorability(npcId, -160); // 80 - 160 → -80 冷淡
    const malus = rewardEvents(defWithRewards({ rewardGiverNpcId: npcId }), state(), playerId);
    for (const event of malus) {
      expect(event.reason).toContain("（好感减成 ×0.7）");
    }

    // 倍率信息只进 reason 文本，不进事件载荷（schema additionalProperties: false）
    for (const event of [...bonus, ...malus]) {
      expect(event.payload).not.toHaveProperty("multiplier");
      expect(event.payload).not.toHaveProperty("baseAmount");
    }
  });
});
