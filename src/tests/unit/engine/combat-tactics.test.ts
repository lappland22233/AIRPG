import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameState } from "@/modules/engine/game-state";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { currentActor } from "@/modules/engine/combat-engine";
import type { GameEvent } from "@/types";

describe("M1.2: 战斗战术深度（前后排站位与架势槽）", () => {
  let runtime: GameRuntime;
  let state: GameState;
  let playerId: string;
  let enemyFrontId: string;
  let enemyBackId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    const startLocId = world.locations[0].id;

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "战术大师",
      startLocationId: startLocId,
      startingGold: 100,
    });
    state = runtime.getState();
    playerId = runtime.getPlayer()!.id;

    // 设置玩家超高敏捷与力量确保必定命中且威力强大
    const player = state.characters.get(playerId)!;
    player.finalAttributes = {
      ...player.finalAttributes,
      agility: 100,
      strength: 50,
    };

    // 创建两名敌人：前排重装兵（设置充沛血量以防单次暴击致死）与后排法师
    const frontNpc = createNpcCharacter(world, runtime.timelineId, {
      name: "前排重装兵",
      locationId: startLocId,
      level: 1,
    });
    frontNpc.hp = 1000;
    frontNpc.maxHp = 1000;
    const backNpc = createNpcCharacter(world, runtime.timelineId, {
      name: "后排法师",
      locationId: startLocId,
      level: 1,
    });
    await runtime.spawnCharacter(frontNpc);
    await runtime.spawnCharacter(backNpc);

    enemyFrontId = frontNpc.id;
    enemyBackId = backNpc.id;
  });

  it("当敌方前排存活时，近战攻击无法直接攻击后排目标", async () => {
    // 开启战斗，指定站位：frontNpc 在前排，backNpc 在后排
    await runtime.startCombat([enemyFrontId, enemyBackId], {
      positions: {
        [enemyFrontId]: "front",
        [enemyBackId]: "back",
      },
    });

    const combat = runtime.getCombat()!;
    expect(combat).toBeDefined();

    // 尝试直接攻击后排，应当被拦截抛出异常
    await expect(
      runtime.combatAct({
        actorId: playerId,
        kind: "attack",
        targetId: enemyBackId,
      }),
    ).rejects.toThrow("受到敌方前排掩护阻挡");

    // 攻击前排应当成功
    const frontRes = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyFrontId,
    });
    expect(frontRes.committed).toBe(true);
  });

  it("当架势值被打崩归零时，触发 COMBAT_POSTURE_CHANGED 并进入失衡瘫痪状态", async () => {
    await runtime.startCombat([enemyFrontId]);
    const combat = runtime.getCombat()!;
    const frontParticipant = combat.participants.find((p) => p.characterId === enemyFrontId)!;

    // 将敌人架势值调低，使得一次攻击足以破防
    frontParticipant.postureCurrent = 5;

    let postureEvent: GameEvent | undefined;
    let lastRes: any;
    for (let i = 0; i < 5; i++) {
      const current = runtime.getCombat();
      if (!current || current.status !== "active" || currentActor(current) !== playerId) break;
      const res = await runtime.combatAct({
        actorId: playerId,
        kind: "attack",
        targetId: enemyFrontId,
      });
      expect(res.committed).toBe(true);
      lastRes = res;
      postureEvent = res.events.find(
        (e) => e.type === "COMBAT_POSTURE_CHANGED" && e.payload.isStaggered === true,
      );
      if (postureEvent) break;
    }

    expect(postureEvent).toBeDefined();
    expect(postureEvent?.payload.isStaggered).toBe(true);
    expect(postureEvent?.payload.postureAfter).toBe(0);

    // 验证失衡导致该角色跳过行动并随后恢复架势
    const recoveryEvent = lastRes?.events.find(
      (e: any) => e.type === "COMBAT_POSTURE_CHANGED" && e.payload.isStaggered === false,
    );
    expect(recoveryEvent).toBeDefined();
    expect(recoveryEvent?.payload.postureAfter).toBeGreaterThan(0);
  });
});
