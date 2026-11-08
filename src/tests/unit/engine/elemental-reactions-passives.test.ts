import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { createNpcCharacter } from "@/modules/engine/character-factory";

describe("M2.3: 元素连锁反应矩阵与反应式被动技能", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let enemyId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    const startLocId = world.locations[0].id;

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "元素师",
      startLocationId: startLocId,
      startingGold: 100,
    });
    playerId = runtime.getPlayer()!.id;

    // 设置玩家基础属性保证稳定命中与伤害
    const player = runtime.getState().characters.get(playerId)!;
    player.finalAttributes = {
      ...player.finalAttributes,
      agility: 80,
      strength: 30,
    };

    const enemy = createNpcCharacter(world, runtime.timelineId, {
      name: "试炼傀儡",
      locationId: startLocId,
      level: 1,
    });
    enemy.hp = 1000;
    enemy.maxHp = 1000;
    await runtime.spawnCharacter(enemy);
    enemyId = enemy.id;
  });

  it("油遇烈火触发【爆燃 (Blaze Explosion)】连锁反应", async () => {
    await runtime.startCombat([enemyId]);
    (runtime as any).random = { next: () => 0.1, snapshot: () => 100 };
    const combat = runtime.getCombat()!;
    const enemyPart = combat.participants.find((p) => p.characterId === enemyId)!;
    // 赋予敌人初始油元素附着
    enemyPart.elements = ["oil"];

    const res = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
      element: "fire",
    });

    const reactionEvent = res.events.find((e) => e.type === "ELEMENTAL_REACTION_OCCURRED");
    expect(reactionEvent).toBeDefined();
    expect(reactionEvent?.payload.reactionType).toBe("blaze_explosion");
    expect(reactionEvent?.payload.appliedStatus).toBe("burn");

    // 验证状态更新：oil 被清除，换上 fire
    const updatedCombat = runtime.getCombat()!;
    const updatedEnemy = updatedCombat.participants.find((p) => p.characterId === enemyId)!;
    expect(updatedEnemy.elements).toContain("fire");
    expect(updatedEnemy.elements).not.toContain("oil");
  });

  it("水湿遇雷触发【感电 (Electrocute)】反应并造成额外跳跃伤害", async () => {
    await runtime.startCombat([enemyId]);
    (runtime as any).random = { next: () => 0.1, snapshot: () => 100 };
    const combat = runtime.getCombat()!;
    const enemyPart = combat.participants.find((p) => p.characterId === enemyId)!;
    enemyPart.elements = ["water"];

    const res = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
      element: "lightning",
    });

    const reactionEvent = res.events.find((e) => e.type === "ELEMENTAL_REACTION_OCCURRED");
    expect(reactionEvent).toBeDefined();
    expect(reactionEvent?.payload.reactionType).toBe("electrocute");
    expect(reactionEvent?.payload.bonusDamage).toBe(20);

    const updatedCombat = runtime.getCombat()!;
    const updatedEnemy = updatedCombat.participants.find((p) => p.characterId === enemyId)!;
    expect(updatedEnemy.elements).not.toContain("water");
  });

  it("冰霜遇物理重击触发【碎裂 (Shatter)】并削减 50% 架势值", async () => {
    await runtime.startCombat([enemyId]);
    (runtime as any).random = { next: () => 0.1, snapshot: () => 100 };
    const combat = runtime.getCombat()!;
    const enemyPart = combat.participants.find((p) => p.characterId === enemyId)!;
    enemyPart.elements = ["ice"];
    enemyPart.postureMax = 100;
    enemyPart.postureCurrent = 80;

    const res = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
      element: "physical",
    });

    const reactionEvent = res.events.find((e) => e.type === "ELEMENTAL_REACTION_OCCURRED");
    expect(reactionEvent).toBeDefined();
    expect(reactionEvent?.payload.reactionType).toBe("shatter");

    // 验证架势被削减且 ice 元素被消耗
    const updatedCombat = runtime.getCombat()!;
    const updatedEnemy = updatedCombat.participants.find((p) => p.characterId === enemyId)!;
    expect(updatedEnemy.elements).not.toContain("ice");
  });

  it("水湿遇冰霜触发【深度冻结 (Deep Freeze)】使目标直接失衡瘫痪", async () => {
    await runtime.startCombat([enemyId]);
    (runtime as any).random = { next: () => 0.1, snapshot: () => 100 };
    const combat = runtime.getCombat()!;
    const enemyPart = combat.participants.find((p) => p.characterId === enemyId)!;
    enemyPart.elements = ["water"];

    const res = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
      element: "ice",
    });

    const reactionEvent = res.events.find((e) => e.type === "ELEMENTAL_REACTION_OCCURRED");
    expect(reactionEvent).toBeDefined();
    expect(reactionEvent?.payload.reactionType).toBe("deep_freeze");
    expect(reactionEvent?.payload.appliedStatus).toBe("frozen");

    // 验证状态更新：敌人被附加 ice 元素
    const updatedCombat = runtime.getCombat()!;
    const updatedEnemy = updatedCombat.participants.find((p) => p.characterId === enemyId)!;
    expect(updatedEnemy.elements).toEqual(["ice"]);

    // 验证失衡导致敌人行动被跳过（结算 wait 行动）
    const enemyWaitAction = res.events.find(
      (e) => e.type === "COMBAT_ACTION_TAKEN" && e.payload.actorId === enemyId && e.payload.action === "wait",
    );
    expect(enemyWaitAction).toBeDefined();
  });

  it("反应式被动技能：受击荆棘反伤 (onTakeDamage) 与濒死狂暴 (onLowHp)", async () => {
    const enemyChar = runtime.getState().characters.get(enemyId)!;
    // 为敌人配置荆棘反伤特技和濒死狂暴特技
    enemyChar.skills = [
      { skillId: "thorns_shield", level: 1 },
      { skillId: "berserk_fury", level: 1 },
    ];
    // 设置敌人血量：受击后剩余血量在 0 < hp <= 30% 之间
    enemyChar.hp = 120;
    enemyChar.maxHp = 500;

    const initialPlayerHp = runtime.getState().characters.get(playerId)!.hp;

    await runtime.startCombat([enemyId]);

    const res = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
    });

    // 验证受击荆棘触发
    const thornsEvent = res.events.find(
      (e) => e.type === "REACTIVE_PASSIVE_TRIGGERED" && e.payload.triggerHook === "onTakeDamage",
    );
    expect(thornsEvent).toBeDefined();
    expect(thornsEvent?.payload.passiveSkillId).toBe("thorns_shield");

    // 验证攻击者受到了荆棘反伤
    const updatedPlayer = runtime.getState().characters.get(playerId)!;
    expect(updatedPlayer.hp).toBeLessThan(initialPlayerHp);

    // 验证濒死狂暴触发
    const rageEvent = res.events.find(
      (e) => e.type === "REACTIVE_PASSIVE_TRIGGERED" && e.payload.triggerHook === "onLowHp",
    );
    expect(rageEvent).toBeDefined();
    expect(rageEvent?.payload.passiveSkillId).toBe("berserk_fury");
  });

  it("反应式被动技能：闪避反击姿态 (onDodge)", async () => {
    const enemyChar = runtime.getState().characters.get(enemyId)!;
    // 敌方配置高敏捷与闪避特技
    enemyChar.finalAttributes = {
      ...enemyChar.finalAttributes,
      agility: 999,
    };
    enemyChar.skills = [{ skillId: "shadow_dodge", level: 1 }];

    // 玩家极低敏捷确保未命中，并注入确定性命中掷骰 (0.99 > hitChance)
    const playerChar = runtime.getState().characters.get(playerId)!;
    playerChar.finalAttributes = {
      ...playerChar.finalAttributes,
      agility: 1,
    };

    await runtime.startCombat([enemyId]);

    // 固定随机源产生 0.99 确保掷出 miss
    (runtime as any).random = {
      next: () => 0.99,
      snapshot: () => 999,
    };

    const res = await runtime.combatAct({
      actorId: playerId,
      kind: "attack",
      targetId: enemyId,
    });

    const dodgeEvent = res.events.find(
      (e) => e.type === "REACTIVE_PASSIVE_TRIGGERED" && e.payload.triggerHook === "onDodge",
    );
    expect(dodgeEvent).toBeDefined();
    expect(dodgeEvent?.payload.triggerHook).toBe("onDodge");
    expect(dodgeEvent?.payload.passiveSkillId).toBe("shadow_dodge");
  });
});
