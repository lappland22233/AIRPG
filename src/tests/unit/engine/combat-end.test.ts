/**
 * 战斗结束判定纯函数化（P1-5）：`checkCombatEnd` 只读 state/combat、只返回事件与判定结果，
 * 不再直接改 `combat.status`（结束状态由回合管道在提交成功后写回会话）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { checkCombatEnd, startCombat } from "@/modules/engine/combat-engine";
import { applyEvent, type GameState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { createEmptyState } from "@/modules/engine/game-state";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import { uuid } from "@/db/uuid";
import type { GameEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let state: GameState;
let playerId: string;
let enemyId: string;

function killEvent(targetId: string, actorId: string): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-test",
    seq: 1,
    type: "CHARACTER_DIED",
    actorId,
    targetIds: [targetId],
    payload: { characterId: targetId, cause: "测试" },
    occurredAt: state.worldTime,
    sourceActionId: "action-test",
    rulesetVersion: state.rulesetVersion,
    importance: "S",
  };
}

describe("战斗结束判定（纯函数）", () => {
  beforeEach(() => {
    world = testWorld();
    state = createEmptyState(world, "main");
    const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
    player.timelineId = state.timelineId;
    state.characters.set(player.id, player);
    playerId = player.id;
    const enemy = createNpcCharacter(world, state.timelineId, { name: "敌手", locationId: world.locations[0].id });
    state.characters.set(enemy.id, enemy);
    enemyId = enemy.id;
  });

  it("判定胜利：产出 COMBAT_ENDED + 战利品，且不改 combat.status", () => {
    const { combat } = startCombat(state, [playerId], [enemyId], 12345);
    applyEvent(state, killEvent(enemyId, playerId));

    const result = checkCombatEnd(state, combat);
    expect(result.outcome).toBe("won");
    expect(result.events.map((e) => e.type)).toContain("COMBAT_ENDED");
    // 关键断言（P1-5）：会话状态未被派生函数修改，由调用方在提交成功后写入
    expect(combat.status).toBe("active");
  });

  it("判定失败：我方全灭 → 产出 COMBAT_ENDED，不改 combat.status", () => {
    const { combat } = startCombat(state, [playerId], [enemyId], 999);
    applyEvent(state, killEvent(playerId, enemyId));

    const result = checkCombatEnd(state, combat);
    expect(result.outcome).toBe("lost");
    expect(result.events.some((e) => e.type === "COMBAT_ENDED")).toBe(true);
    expect(combat.status).toBe("active");
  });

  it("双方均有存活：继续战斗（outcome 为 null，无事件）", () => {
    const { combat } = startCombat(state, [playerId], [enemyId], 7);
    const result = checkCombatEnd(state, combat);
    expect(result.outcome).toBeNull();
    expect(result.events).toHaveLength(0);
    expect(combat.status).toBe("active");
  });
});
