import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eventsRepository } from "@/db/repositories/events-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { planCombatTurn } from "@/modules/engine/combat-turn";
import { SeedableRandom } from "@/modules/engine/random-source";
import { TransactionEngine } from "@/modules/engine/transaction-engine";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

const enemyId = "combat-persistence-enemy";
const questId = "combat-kill-quest";
async function setup(options: { ap?: number; deathEnabled?: boolean; maxHp?: number; enemyHp?: number; enemyAgility?: number; killQuest?: boolean; allowExit?: boolean; statusPotion?: number; vitalitySkill?: boolean; vitalitySelfDamage?: boolean; allySkill?: boolean } = {}) {
  const world = testWorld();
  world.npcs = [];
  world.quests = options.killQuest ? [{
    id: questId, title: "消灭对手", description: "仅死亡算作消灭", type: "side", repeatable: false, prerequisites: [], stages: [],
    objectives: [{ objectiveId: "kill-enemy", description: "消灭对手", type: "kill", targetId: enemyId, required: 1 }],
    successConditions: [{ kind: "questObjectivesCompleted", questId }], failureConditions: [], rewards: {}, relatedCharacters: [], relatedLocations: [],
  }] : [];
  world.story = undefined;
  world.intro = undefined;
  world.ruleset.endingConditions = [];
  world.ruleset.combat = { ...world.ruleset.combat, turnOrder: "speed", actionPointsPerTurn: options.ap ?? 2,
    deathEnabled: options.deathEnabled ?? true, lootRules: "auto", allowRetreat: options.allowExit ?? true, allowSurrender: options.allowExit ?? true };
  world.ruleset.formulas.maxHp = String(options.maxHp ?? 1000);
  world.ruleset.formulas.damage = "4";
  world.ruleset.formulas.hitChance = "98";
  world.ruleset.formulas.critChance = 0;
  if (options.statusPotion) {
    world.items.push({ id: "status-potion", name: "状态药水", category: "消耗品", description: "", rarity: "common", weight: 1,
      maxStack: 10, currencyId: world.currencies[0].id, unique: false, tradeable: true, droppable: true, consumable: true,
      useEffects: [{ kind: "addStatus", effectId: "potion-status", durationTurns: options.statusPotion }] });
  }
  if (options.vitalitySkill) {
    world.ruleset.formulas.maxHp = "10 * constitution";
    world.ruleset.formulas.damage = "150";
    world.ruleset.formulas.hitChance = "100";
    world.skills.push({ id: "vitality-skill", name: "坚韧治疗", description: "", type: "active", target: "self", maxLevel: 1,
      effects: [{ kind: "attributeBonus", attribute: "constitution", amount: 10, temporary: true, durationTurns: 2 }, { kind: "heal", amount: 100 },
        ...(options.vitalitySelfDamage ? [{ kind: "damage" as const, amount: 150 }] : [])] });
    world.initialSkills = [...(world.initialSkills ?? []), { skillId: "vitality-skill", level: 1 }];
  }
  if (options.allySkill) {
    world.skills.push({ id: "ally-heal", name: "治疗盟友", description: "", type: "active", target: "ally", maxLevel: 1,
      effects: [{ kind: "heal", amount: 20 }] });
    world.initialSkills = [...(world.initialSkills ?? []), { skillId: "ally-heal", level: 1 }];
  }
  const runtime = await startTemplateWorld(world);
  const playerId = runtime.getPlayer()!.id;
  const enemy = createNpcCharacter(world, runtime.timelineId, {
    id: enemyId, name: "耐久对手", locationId: runtime.getPlayer()!.locationId, attributeBonus: { agility: options.enemyAgility ?? -100 },
  });
  if (options.enemyHp !== undefined) enemy.hp = options.enemyHp;
  await runtime.spawnCharacter(enemy);
  return { runtime, playerId, world };
}

function combatEffects(events: Array<{ type: string; payload: Record<string, unknown> }>) {
  return events.filter((event) => ["COMBAT_ACTION_TAKEN", "DAMAGE_APPLIED", "CHARACTER_ACTION_COMPLETED"].includes(event.type))
    .map(({ type, payload }) => ({ type, payload }));
}

describe("战斗真实提交、恢复与事务", () => {
  beforeEach(async () => { await resetDatabase(); vi.spyOn(Date, "now").mockReturnValue(1); });
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { mode: "sparring" as const, worldDeath: true, dies: false },
    { mode: "lethal" as const, worldDeath: false, dies: true },
  ])("逐场模式 $mode 覆盖世界规则，结果和任务在刷新后保留", async ({ mode, worldDeath, dies }) => {
    const { runtime, playerId } = await setup({ deathEnabled: worldDeath, killQuest: true, enemyHp: 1 });
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId } });
    await runtime.startCombat([enemyId], { mode, includeAllies: false });
    const reloaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(reloaded.getCombat()?.mode).toBe(mode);
    for (let i = 0; i < 3 && reloaded.getCombat()?.status === "active"; i++) {
      await reloaded.combatAct({ actorId: playerId, kind: "attack", targetId: enemyId });
    }
    const events = await eventsRepository.byTimeline(reloaded.timelineId);
    expect(events.some(event => event.type === "CHARACTER_DIED" && event.payload.characterId === enemyId)).toBe(dies);
    expect(events.some(event => event.type === "CHARACTER_INCAPACITATED" && event.payload.characterId === enemyId)).toBe(!dies);
    if (!dies) expect(events.some(event => ["LOOT_DROPPED", "ITEM_ACQUIRED", "GOLD_CHANGED"].includes(event.type))).toBe(false);
    expect(reloaded.getState().quests.get(questId)!.objectives[0].current).toBe(dies ? 1 : 0);
    const replay = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(replay.getCombat()?.mode).toBe(mode);
    expect(replay.getState().characters.get(enemyId)?.alive).toBe(!dies);
  });

  it("高速对手开场击倒玩家仍遵从比试模式并在刷新后恢复", async () => {
    const { runtime } = await setup({ deathEnabled: true, maxHp: 1, enemyAgility: 100 });
    const result = await runtime.startCombat([enemyId], { mode: "sparring" });
    expect(result.events.some(event => event.type === "CHARACTER_DIED")).toBe(false);
    expect(result.events.some(event => event.type === "CHARACTER_INCAPACITATED")).toBe(true);
    expect(runtime.getCombat()).toMatchObject({ mode: "sparring", status: "lost" });
    expect(runtime.getPlayer()).toMatchObject({ alive: true, hp: 1 });
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(loaded.getCombat()).toMatchObject({ mode: "sparring", status: "lost" });
    expect(loaded.getPlayer()).toMatchObject({ alive: true, hp: 1 });
  });

  it.each([1, 2])("消耗品状态持续 %s 次后续本人行动：探索和战斗均可刷新恢复", async duration => {
    for (const inCombat of [false, true]) {
      const { runtime, playerId } = await setup({ ap: 1, statusPotion: duration });
      await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: "status-potion", quantity: 1 } });
      if (inCombat) {
        await runtime.startCombat([enemyId]);
        await runtime.combatAct({ actorId: playerId, kind: "item", itemId: "status-potion" });
      } else {
        await runtime.submit({ type: "use_item", actorId: playerId, parameters: { itemId: "status-potion" } });
      }
      expect(runtime.getPlayer()!.statusEffects.find(effect => effect.effectId === "potion-status")?.remainingTurns).toBe(duration);
      const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
      expect(loaded.getPlayer()!.statusEffects.find(effect => effect.effectId === "potion-status")?.remainingTurns).toBe(duration);
      if (inCombat) await loaded.combatAct({ actorId: playerId, kind: "attack", targetId: enemyId });
      else await loaded.submit({ type: "attempt", actorId: playerId, parameters: { intent: "观察" } });
      const effect = loaded.getPlayer()!.statusEffects.find(entry => entry.effectId === "potion-status");
      expect(effect?.remainingTurns).toBe(duration === 1 ? undefined : 1);
    }
  });

  it("生命上限增益与治疗先于敌方伤害结算，不会误判死亡", async () => {
    const { runtime, playerId } = await setup({ ap: 1, vitalitySkill: true });
    expect(runtime.getPlayer()).toMatchObject({ hp: 100, maxHp: 100 });
    await runtime.startCombat([enemyId]);
    const planned = planCombatTurn(runtime.getState(), runtime.getCombat()!, { actorId: playerId, kind: "skill", skillId: "vitality-skill" },
      new SeedableRandom(runtime.serialize().combatRandomState!), [], () => undefined);
    expect(planned.events.some(event => event.type === "CHARACTER_DIED" && event.payload.characterId === playerId)).toBe(false);
    const result = await runtime.combatAct({ actorId: playerId, kind: "skill", skillId: "vitality-skill" });
    expect(result.events.some(event => event.type === "CHARACTER_DIED" && event.payload.characterId === playerId)).toBe(false);
    expect(runtime.getPlayer()).toMatchObject({ hp: 50, maxHp: 200, alive: true });
    expect(runtime.getCombat()?.status).toBe("active");
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(loaded.getPlayer()).toMatchObject({ hp: 50, maxHp: 200, alive: true });
  });

  it("同一战斗技能按顺序增益、治疗和伤害，提交及刷新后仍存活", async () => {
    const { runtime, playerId } = await setup({ ap: 2, vitalitySkill: true, vitalitySelfDamage: true });
    await runtime.startCombat([enemyId]);
    const result = await runtime.combatAct({ actorId: playerId, kind: "skill", skillId: "vitality-skill" });
    expect(result.events.find(event => event.type === "DAMAGE_APPLIED" && event.payload.targetId === playerId)?.payload.hpAfter).toBe(50);
    expect(result.events.some(event => event.type === "CHARACTER_DIED" && event.payload.characterId === playerId)).toBe(false);
    expect(runtime.getPlayer()).toMatchObject({ hp: 50, maxHp: 200, alive: true });
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(loaded.getPlayer()).toMatchObject({ hp: 50, maxHp: 200, alive: true });
  });

  it("战斗结束后招募原对手，可按当前队伍阵营治疗", async () => {
    const { runtime, playerId } = await setup({ deathEnabled: false, enemyHp: 1, allySkill: true });
    await runtime.startCombat([enemyId]);
    for (let action = 0; action < 3 && runtime.getCombat()?.status === "active"; action++) {
      await runtime.combatAct({ actorId: playerId, kind: "attack", targetId: enemyId });
    }
    expect(runtime.getCombat()?.status).toBe("won");
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: enemyId } });
    expect(runtime.getState().party).toContain(enemyId);
    const result = await runtime.submit({ type: "use_skill", actorId: playerId, targetIds: [enemyId], parameters: { skillId: "ally-heal" } });
    expect(result.events.some(event => event.type === "CHARACTER_HEALED" && event.payload.targetId === enemyId)).toBe(true);
    expect(runtime.getState().characters.get(enemyId)?.hp).toBe(21);
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(loaded.getState().characters.get(enemyId)?.hp).toBe(21);
  });

  it("中途快照刷新保留AP、行动者、防御与随机状态，后续结算使用同一随机序列", async () => {
    const { runtime, playerId } = await setup();
    await runtime.startCombat([enemyId]);
    await runtime.combatAct({ actorId: playerId, kind: "attack", targetId: enemyId });
    const before = runtime.serialize();
    expect(runtime.getCombat()!.participants.find((participant) => participant.characterId === playerId)?.actionPoints).toBe(1);
    await createSnapshot(runtime, "manual");
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(loaded.getCombat()).toEqual(runtime.getCombat());
    expect(loaded.serialize().combatRandomState).toBe(before.combatRandomState);
    expect(loaded.getCombat()!.participants.map((participant) => participant.guarding)).toEqual(runtime.getCombat()!.participants.map((participant) => participant.guarding));
    const expected = planCombatTurn(loaded.getState(), loaded.getCombat()!, { actorId: playerId, kind: "attack", targetId: enemyId },
      new SeedableRandom(before.combatRandomState!), [], () => undefined);
    const continued = await loaded.combatAct({ actorId: playerId, kind: "attack", targetId: enemyId });
    expect(combatEffects(continued.events)).toEqual(combatEffects(expected.events));
    expect(loaded.getCombat()).toEqual(expected.nextCombat);
  });

  it("2AP同屏并发指令与刷新后重试只消耗一次AP和本人行动时钟", async () => {
    const { runtime, playerId } = await setup();
    await runtime.startCombat([enemyId]);
    const request = { actorId: playerId, kind: "attack" as const, targetId: enemyId, expectedSequence: 0 };
    const before = runtime.serialize();
    const result = await Promise.all([runtime.combatAct(request), runtime.combatAct(request)]);
    expect(result.filter((entry) => entry.duplicate)).toHaveLength(1);
    expect(runtime.getCombat()!.commandSequence).toBe(1);
    expect(runtime.getCombat()!.participants.find((participant) => participant.characterId === playerId)?.actionPoints).toBe(1);
    expect(runtime.getPlayer()!.actionCount).toBe(1);
    expect(runtime.getState().turnCount).toBe(before.turnCount);
    expect(runtime.getWorldTime()).toBe(before.worldTime);
    const eventsBeforeReload = await eventsRepository.byTimeline(runtime.timelineId);
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect((await loaded.combatAct(request)).duplicate).toBe(true);
    expect(loaded.getCombat()!.commandSequence).toBe(1);
    expect(loaded.getPlayer()!.actionCount).toBe(1);
    expect(await eventsRepository.byTimeline(runtime.timelineId)).toEqual(eventsBeforeReload);
  });

  it("严格系统提交写失败回滚HP、AP、行动时钟、随机和日志，同一请求可重试", async () => {
    const { runtime, playerId } = await setup();
    await runtime.startCombat([enemyId]);
    const before = runtime.serialize();
    const sessionBefore = structuredClone(runtime.getCombat());
    const eventsBefore = await eventsRepository.byTimeline(runtime.timelineId);
    const request = { actorId: playerId, kind: "attack" as const, targetId: enemyId, expectedSequence: 0 };
    const expected = planCombatTurn(runtime.getState(), runtime.getCombat()!, request, new SeedableRandom(before.combatRandomState!), [], () => undefined);
    const commit = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(new Error("模拟战斗写入失败"));
    await expect(runtime.combatAct(request)).rejects.toThrow(/战斗写入失败/);
    expect(runtime.serialize()).toEqual(before);
    expect(runtime.getCombat()).toEqual(sessionBefore);
    expect(await eventsRepository.byTimeline(runtime.timelineId)).toEqual(eventsBefore);
    commit.mockRestore();
    const retried = await runtime.combatAct(request);
    expect(retried.duplicate).not.toBe(true);
    expect(combatEffects(retried.events)).toEqual(combatEffects(expected.events));
    expect(runtime.getCombat()).toEqual(expected.nextCombat);
  });

  it("非致死胜利与玩家败北恢复1HP，刷新后可继续探索", async () => {
    const win = await setup({ deathEnabled: false, enemyHp: 1 });
    await win.runtime.startCombat([enemyId]);
    await win.runtime.combatAct({ actorId: win.playerId, kind: "attack", targetId: enemyId });
    expect(win.runtime.getCombat()!.status).toBe("won");
    expect(win.runtime.getState().characters.get(enemyId)).toMatchObject({ hp: 1, alive: true, actionState: "idle" });
    const loss = await setup({ deathEnabled: false, maxHp: 1 });
    await loss.runtime.startCombat([enemyId]);
    await loss.runtime.combatAct({ actorId: loss.playerId, kind: "defend" });
    expect(loss.runtime.getCombat()!.status).toBe("lost");
    expect(loss.runtime.getPlayer()).toMatchObject({ hp: 1, alive: true, actionState: "idle" });
    for (const { runtime } of [win, loss]) {
      const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
      const continued = await loaded.submit({ type: "attempt", actorId: loaded.getPlayer()!.id, parameters: { intent: "战后继续观察" } });
      expect(continued.committed).toBe(true);
    }
  });

  it("撤退投降的API门禁拒绝且不留副作用，允许时均无奖励结束", async () => {
    for (const kind of ["flee", "surrender"] as const) {
      const blocked = await setup({ allowExit: false });
      await blocked.runtime.startCombat([enemyId]);
      const before = blocked.runtime.serialize();
      await expect(blocked.runtime.combatAct({ actorId: blocked.playerId, kind })).rejects.toThrow(/不允许/);
      expect(blocked.runtime.serialize()).toEqual(before);
      const allowed = await setup();
      await allowed.runtime.startCombat([enemyId]);
      const result = await allowed.runtime.combatAct({ actorId: allowed.playerId, kind });
      expect(allowed.runtime.getCombat()!.status).toBe(kind === "flee" ? "fled" : "surrendered");
      expect(result.events.some((event) => ["GOLD_CHANGED", "ITEM_ACQUIRED", "LOOT_DROPPED"].includes(event.type))).toBe(false);
    }
  });

  it("致死事件推进kill目标一次，非致死击倒不冒充死亡", async () => {
    for (const deathEnabled of [true, false]) {
      const { runtime, playerId } = await setup({ deathEnabled, killQuest: true, enemyHp: 1 });
      await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId } });
      await runtime.startCombat([enemyId]);
      for (let action = 0; action < 3 && runtime.getCombat()?.status === "active"; action += 1) {
        await runtime.combatAct({ actorId: playerId, kind: "attack", targetId: enemyId });
      }
      expect(runtime.getCombat()?.status).toBe("won");
      const quest = runtime.getState().quests.get(questId)!;
      expect(quest.objectives[0].current).toBe(deathEnabled ? 1 : 0);
      expect(quest.status).toBe(deathEnabled ? "completed" : "active");
      const events = await eventsRepository.byTimeline(runtime.timelineId);
      expect(events.filter((event) => event.type === "CHARACTER_DIED" && event.payload.characterId === enemyId)).toHaveLength(deathEnabled ? 1 : 0);
      const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
      expect(loaded.getState().quests.get(questId)!.objectives[0].current).toBe(deathEnabled ? 1 : 0);
    }
  });

  it("战斗外非致死伤害不会让玩家永久失去行动能力", async () => {
    const { runtime, playerId } = await setup({ deathEnabled: false, maxHp: 1 });
    const result = await runtime.submitProposals({
      actionId: "ai-prop-nonlethal", turnId: "nonlethal", events: [{
        type: "DAMAGE_APPLIED", actorId: enemyId, targetIds: [playerId],
        payload: { targetId: playerId, amount: 1, damageType: "测试" }, reason: "测试", importance: "B",
      }],
    });
    expect(result.events.map((event) => event.type)).toContain("CHARACTER_INCAPACITATED");
    expect(result.events.map((event) => event.type)).toContain("CHARACTER_RECOVERED");
    expect(runtime.getPlayer()).toMatchObject({ hp: 1, alive: true, actionState: "idle" });
    const loaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(loaded.getPlayer()).toMatchObject({ hp: 1, alive: true, actionState: "idle" });
    expect((await loaded.submit({ type: "attempt", actorId: playerId, parameters: { intent: "继续前进" } })).committed).toBe(true);
  });
});
