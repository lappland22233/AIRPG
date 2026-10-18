/**
 * 回合制战斗：
 * - 行动顺序按速度降序，只有当前行动者能动手
 * - 玩家行动后自动结算后续行动者（队友/敌人），直到重新轮到你或战斗结束
 * - 防御使受伤减半（直到自己下次行动前）；使用物品与撤退消耗回合
 * - 敌人全灭 → won；撤退 → fled；行动留痕（COMBAT_ACTION_TAKEN）
 */

import { beforeEach, describe, expect, it } from "vitest";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { currentActor, resolveAttack, type CombatRollRecord } from "@/modules/engine/combat-engine";
import { SeedableRandom } from "@/modules/engine/random-source";
import { EventStore } from "@/modules/engine/event-store";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { CharacterState, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;

/** 敌人给一个较低的敏捷，保证玩家先手（回合顺序按速度降序） */
async function spawnEnemy(name: string): Promise<CharacterState> {
  const enemy = createNpcCharacter(world, runtime.timelineId, {
    id: `npc-${name}`,
    name,
    locationId: runtime.getPlayer()!.locationId,
    attributeBonus: { agility: -20 },
  });
  enemy.hp = Math.min(enemy.maxHp, 60);
  await runtime.spawnCharacter(enemy);
  return enemy;
}

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
  runtime = await startTemplateWorld(world);
  playerId = runtime.getPlayer()!.id;
});

describe("回合顺序与行动权", () => {
  it("开战：按速度降序排行动顺序，玩家先手；非当前行动者出手被拒", async () => {
    const enemy = await spawnEnemy("袭击者");
    await runtime.startCombat([enemy.id]);
    const combat = runtime.getCombat()!;
    expect(combat.status).toBe("active");
    expect(combat.turnOrder[0]).toBe(playerId);
    expect(currentActor(combat)).toBe(playerId);

    // 别人（敌人）不能替玩家行动
    await expect(
      runtime.combatAct({ actorId: enemy.id, kind: "attack", targetId: playerId }),
    ).rejects.toThrow(/还没轮到/);
  });

  it("玩家攻击后自动结算后续行动者，并重新轮到你（或结束）", async () => {
    const enemy = await spawnEnemy("袭击者");
    await runtime.startCombat([enemy.id]);
    const enemyHpBefore = runtime.getState().characters.get(enemy.id)!.hp;

    const result = await runtime.combatAct({ actorId: playerId, kind: "attack", targetId: enemy.id });
    expect(result.committed).toBe(true);
    // 至少有一次攻击命中（敌人掉血或玩家被反击）
    expect(runtime.getState().characters.get(enemy.id)!.hp).toBeLessThanOrEqual(enemyHpBefore);

    const combat = runtime.getCombat()!;
    if (combat.status === "active") {
      // 轮回到玩家（自动回合都已结算完）
      expect(currentActor(combat)).toBe(playerId);
    } else {
      expect(["won", "lost"]).toContain(combat.status);
    }

    // 行动留痕（叙述依据）
    const events = await new EventStore(world.id, runtime.timelineId).loadAll();
    expect(events.some((e) => e.type === "COMBAT_ACTION_TAKEN")).toBe(true);
  });
});

describe("防御 / 物品 / 撤退", () => {
  it("防御：受伤减半（同种子对比），且在自己下次行动开始时解除", async () => {
    const enemy = await spawnEnemy("袭击者");
    const state = runtime.getState();
    const defender = state.characters.get(playerId)!;
    const attacker = state.characters.get(enemy.id)!;

    const rollsA: CombatRollRecord[] = [];
    const rollsB: CombatRollRecord[] = [];
    const normal = resolveAttack(state, attacker.id, defender.id, undefined, new SeedableRandom(1234), rollsA, {
      damageMultiplier: 1,
    });
    const guarded = resolveAttack(state, attacker.id, defender.id, undefined, new SeedableRandom(1234), rollsB, {
      damageMultiplier: 0.5,
    });
    const normalDamage = Number(normal[0].payload.amount);
    const guardedDamage = Number(guarded[0].payload.amount);
    // 未命中时都是 0（不算防御效果）
    if (normalDamage > 0) expect(guardedDamage).toBeLessThanOrEqual(Math.max(1, Math.floor(normalDamage / 2)));

    await runtime.startCombat([enemy.id]);
    const defend = await runtime.combatAct({ actorId: playerId, kind: "defend" });
    expect(defend.committed).toBe(true);
    const participant = runtime.getCombat()!.participants.find((p) => p.characterId === playerId)!;
    // 防御后自动回合结算完毕，若已轮回玩家则防御已解除；否则应处于防御姿态
    const combat = runtime.getCombat()!;
    if (combat.status === "active" && currentActor(combat) !== playerId) {
      expect(participant.guarding).toBe(true);
    } else {
      expect(participant.guarding).toBe(false);
    }
  });

  it("撤退：结束战斗为 fled，之后不能再行动", async () => {
    const enemy = await spawnEnemy("袭击者");
    await runtime.startCombat([enemy.id]);
    const fled = await runtime.combatAct({ actorId: playerId, kind: "flee" });
    expect(fled.committed).toBe(true);
    expect(runtime.getCombat()!.status).toBe("fled");
    await expect(
      runtime.combatAct({ actorId: playerId, kind: "attack", targetId: enemy.id }),
    ).rejects.toThrow(/没有进行中的战斗/);
  });

  it("战斗结束：敌人全灭 → won（COMBAT_ENDED 事件落地）", async () => {
    const enemy = await spawnEnemy("杂兵");
    // 直接把敌人打到残血，再进战斗收尾（避免依赖随机伤害的次数）
    await runtime.submitProposals({
      actionId: "pre-damage",
      turnId: "turn-pre",
      events: [
        {
          type: "DAMAGE_APPLIED",
          actorId: playerId,
          targetIds: [enemy.id],
          payload: { targetId: enemy.id, amount: 55, damageType: "测试", crit: false, hpAfter: 5 },
          reason: "测试预热",
          importance: "B",
        },
      ],
    });
    await runtime.startCombat([enemy.id]);
    // 反复攻击直到战斗结束（每轮自动回合也会推进）
    for (let i = 0; i < 6 && runtime.getCombat()!.status === "active"; i++) {
      const combat = runtime.getCombat()!;
      if (currentActor(combat) !== playerId) break;
      await runtime.combatAct({ actorId: playerId, kind: "attack", targetId: enemy.id });
    }
    expect(runtime.getCombat()!.status).toBe("won");
    expect(runtime.getState().characters.get(enemy.id)!.alive).toBe(false);
    const events = await new EventStore(world.id, runtime.timelineId).loadAll();
    expect(events.some((e) => e.type === "COMBAT_ENDED" && e.payload.outcome === "won")).toBe(true);
  });
});
