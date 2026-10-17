/**
 * FAVORABILITY_CHANGED 归约器单元测试。
 *
 * 覆盖：好感度写入 npc.relationships[playerId].favorability（方向：subjectId = NPC、targetId = 玩家）、
 * clamp 收敛到 -100..100、小数增量整数化（Math.round）、旧存档 RelationshipState 缺 favorability
 * 字段时按 0 起累加不炸、sourceEventIds 逐条追溯、valueAfter 仅供对账（不一致以归约结果为准）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { applyEvent, type GameState } from "@/modules/engine/game-state";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let npcId: string;

/** 当前权威状态 */
function state(): GameState {
  return runtime.getState();
}

/** 构造一条 FAVORABILITY_CHANGED 事件（subjectId = NPC，targetId = 玩家） */
function favorEvent(delta: number, extra: Record<string, unknown> = {}): GameEvent {
  return {
    id: uuid(),
    timelineId: runtime.timelineId,
    turnId: "turn-test",
    seq: 1,
    type: "FAVORABILITY_CHANGED",
    targetIds: [],
    payload: { subjectId: npcId, targetId: playerId, delta, ...extra },
    occurredAt: 0,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: "A",
  };
}

/** 读取 NPC → 玩家 的好感度 */
function favorOfNpc(): number | undefined {
  return state().characters.get(npcId)!.relationships[playerId]?.favorability;
}

describe("FAVORABILITY_CHANGED 归约", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
  });

  it("归约写入：好感度累加进 npc.relationships[playerId] 并刷新 updatedAt", () => {
    const event = favorEvent(5);
    applyEvent(state(), event);

    const rel = state().characters.get(npcId)!.relationships[playerId];
    expect(rel.favorability).toBe(5);
    expect(rel.updatedAt).toBe(state().worldTime);
  });

  it("clamp 到 +100：超出上界的增量收敛到 100", () => {
    applyEvent(state(), favorEvent(60));
    expect(favorOfNpc()).toBe(60);
    applyEvent(state(), favorEvent(80));
    expect(favorOfNpc()).toBe(100);
    applyEvent(state(), favorEvent(30));
    expect(favorOfNpc()).toBe(100);
  });

  it("clamp 到 -100：超出下界的减量收敛到 -100", () => {
    applyEvent(state(), favorEvent(-60));
    expect(favorOfNpc()).toBe(-60);
    applyEvent(state(), favorEvent(-80));
    expect(favorOfNpc()).toBe(-100);
    applyEvent(state(), favorEvent(-30));
    expect(favorOfNpc()).toBe(-100);
  });

  it("整数化：小数增量按四舍五入收敛为整数", () => {
    applyEvent(state(), favorEvent(2.6));
    expect(favorOfNpc()).toBe(3);
    applyEvent(state(), favorEvent(-0.6));
    // 3 - 0.6 = 2.4 → 2
    expect(favorOfNpc()).toBe(2);
    expect(Number.isInteger(favorOfNpc())).toBe(true);
  });

  it("旧存档缺 favorability 字段：按 0 起累加，不产生 NaN 也不抛错", () => {
    // 模拟旧存档：RelationshipState 已存在但没有 favorability 字段
    state().characters.get(npcId)!.relationships[playerId] = {
      dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
      updatedAt: 0,
      sourceEventIds: [],
    };

    expect(() => applyEvent(state(), favorEvent(7))).not.toThrow();
    expect(favorOfNpc()).toBe(7);
    expect(Number.isNaN(favorOfNpc())).toBe(false);

    // 继续累加同样正常
    applyEvent(state(), favorEvent(3));
    expect(favorOfNpc()).toBe(10);
  });

  it("sourceEventIds 追溯：逐条追加来源事件 id", () => {
    const first = favorEvent(5);
    const second = favorEvent(-2);
    applyEvent(state(), first);
    applyEvent(state(), second);

    const rel = state().characters.get(npcId)!.relationships[playerId];
    expect(rel.sourceEventIds).toEqual([first.id, second.id]);
  });

  it("valueAfter 仅供对账：与归约结果不一致时不报错，以归约结果为准", () => {
    const event = favorEvent(5, { valueAfter: 999 });
    expect(() => applyEvent(state(), event)).not.toThrow();
    expect(favorOfNpc()).toBe(5);
    // valueAfter 不回写状态
    expect(favorOfNpc()).not.toBe(999);
  });
});
