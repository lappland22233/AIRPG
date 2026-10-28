import { beforeEach, describe, expect, it } from "vitest";
import type { GameEvent, ProposedEvent } from "@/types";
import { startCombat } from "@/modules/engine/combat-engine";
import { planCombatTurn } from "@/modules/engine/combat-turn";
import { buildDamageEvents, normalizeDamageEvents } from "@/modules/engine/combat-events";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { applyEvents, createEmptyState, serializeState, type GameState } from "@/modules/engine/game-state";
import { SeedableRandom } from "@/modules/engine/random-source";
import { testWorld } from "@/tests/helpers/engine-test-utils";

let state: GameState;
const playerId = "player-test";
const enemyId = "enemy-test";
function addNpc(id: string, agility = 1): void {
  const npc = createNpcCharacter(state.world, state.timelineId, { id, name: id, locationId: state.world.locations[0].id });
  npc.finalAttributes.agility = agility;
  npc.maxHp = 1000; npc.hp = 1000;
  state.characters.set(id, npc);
}
function apply(proposed: ProposedEvent[]): void {
  applyEvents(state, proposed.map((event, index): GameEvent => ({
    ...event, id: `event-${state.lastEventSeq}-${index}`, timelineId: state.timelineId, turnId: "turn-test", seq: state.lastEventSeq + index + 1,
    targetIds: event.targetIds ?? [], occurredAt: state.worldTime, sourceActionId: "action-test", rulesetVersion: state.rulesetVersion,
  })));
}
beforeEach(() => {
  const world = testWorld();
  world.ruleset.formulas.damage = "4";
  world.ruleset.formulas.hitChance = "98";
  world.ruleset.formulas.critChance = 0;
  world.ruleset.combat.lootRules = "auto";
  state = createEmptyState(world, "timeline-test");
  const player = createPlayerCharacter(world, { name: "测试玩家", startLocationId: world.locations[0].id });
  player.id = playerId; player.timelineId = state.timelineId; player.maxHp = 1000; player.hp = 1000; player.finalAttributes.agility = 50;
  state.characters.set(playerId, player);
  addNpc(enemyId);
});

describe("可配置战斗顺序", () => {
  it("敏捷排序稳定，同速保留名单顺序", () => {
    addNpc("ally", 50); addNpc("enemy-fast", 60);
    const { combat } = startCombat(state, [playerId, "ally"], [enemyId, "enemy-fast"], 8);
    expect(combat.turnOrder).toEqual(["enemy-fast", playerId, "ally", enemyId]);
  });
  it("随机先攻按同一随机源掷d20并返回消费后的状态", () => {
    state.world.ruleset.combat.turnOrder = "initiative_roll";
    state.characters.get(playerId)!.finalAttributes.agility = 1;
    const expected = new SeedableRandom(42);
    const scores = new Map([playerId, enemyId].map((id) => [id, 1 + expected.int(1, 20)]));
    const first = startCombat(state, [playerId], [enemyId], 42);
    expect(first.combat.turnOrder).toEqual([playerId, enemyId].sort((a, b) => scores.get(b)! - scores.get(a)!));
    expect(first.randomState).toBe(expected.snapshot());
    expect(startCombat(state, [playerId], [enemyId], 42).combat.turnOrder).toEqual(first.combat.turnOrder);
  });
  it("双方交替，人数不等时余下角色排在末尾", () => {
    state.world.ruleset.combat.turnOrder = "alternating";
    addNpc("ally-1"); addNpc("ally-2"); addNpc("enemy-2");
    expect(startCombat(state, [playerId, "ally-1", "ally-2"], [enemyId, "enemy-2"], 1).combat.turnOrder)
      .toEqual([playerId, enemyId, "ally-1", "enemy-2", "ally-2"]);
  });
});

describe("行动点与退出", () => {
  it("精确与强力攻击改变命中和伤害，结束回合交出剩余行动点", () => {
    state.world.ruleset.combat.actionPointsPerTurn = 2;
    const { combat } = startCombat(state, [playerId], [enemyId], 12);
    const attack = (kind: "precise_attack" | "power_attack") => planCombatTurn(state, combat,
      { actorId: playerId, kind, targetId: enemyId }, new SeedableRandom(12), [], () => undefined);
    const precise = attack("precise_attack");
    const power = attack("power_attack");
    expect(precise.events.find(e => e.type === "DAMAGE_APPLIED")?.payload.amount).toBe(3);
    expect(power.events.find(e => e.type === "DAMAGE_APPLIED")?.payload.amount).toBe(6);
    expect(power.nextCombat.participants[0].actionPoints).toBe(1);
    const passed = planCombatTurn(state, combat, { actorId: playerId, kind: "wait" }, new SeedableRandom(12), [], () => undefined);
    expect(passed.events.filter(e => e.type === "COMBAT_ACTION_TAKEN").map(e => e.payload.action)).toEqual(["wait", "attack", "attack"]);
  });
  it("玩家用完AP前不触发自动行动，自动敌人耗完AP后回到玩家", () => {
    state.world.ruleset.combat.actionPointsPerTurn = 2;
    const { combat } = startCombat(state, [playerId], [enemyId], 12);
    const random = new SeedableRandom(12);
    const first = planCombatTurn(state, combat, { actorId: playerId, kind: "attack", targetId: enemyId }, random, [], () => undefined);
    expect(first.nextCombat.participants[0].actionPoints).toBe(1);
    expect(first.events.filter((event) => event.type === "COMBAT_ACTION_TAKEN")).toHaveLength(1);
    expect(combat.commandSequence).toBe(0);
    apply(first.events);
    const second = planCombatTurn(state, first.nextCombat, { actorId: playerId, kind: "attack", targetId: enemyId }, random, [], () => undefined);
    expect(second.events.filter((event) => event.type === "COMBAT_ACTION_TAKEN")).toHaveLength(3);
    expect(second.nextCombat.currentIndex).toBe(0);
    expect(second.nextCombat.participants[0].actionPoints).toBe(2);
    expect(second.nextCombat.commandSequence).toBe(2);
  });
  it("防御耗尽剩余AP，直到本人下回合开始才解除", () => {
    state.world.ruleset.combat.actionPointsPerTurn = 2;
    const { combat } = startCombat(state, [playerId], [enemyId], 2);
    const plan = planCombatTurn(state, combat, { actorId: playerId, kind: "defend" }, new SeedableRandom(2), [], () => undefined);
    const playerDamage = plan.events.filter((event) => event.type === "DAMAGE_APPLIED" && event.payload.targetId === playerId);
    expect(playerDamage).toHaveLength(2);
    expect(playerDamage.every((event) => Number(event.payload.amount) <= 2)).toBe(true);
    expect(plan.nextCombat.participants[0].guarding).toBe(false);
    expect(plan.nextCombat.participants[0].actionPoints).toBe(2);
  });
  it("投降受世界规则控制且不产生奖励", () => {
    const { combat } = startCombat(state, [playerId], [enemyId], 3);
    const plan = planCombatTurn(state, combat, { actorId: playerId, kind: "surrender" }, new SeedableRandom(3), [], () => undefined);
    expect(plan.nextCombat.status).toBe("surrendered");
    expect(plan.events.some((event) => ["ITEM_ACQUIRED", "GOLD_CHANGED", "LOOT_DROPPED"].includes(event.type))).toBe(false);
    state.world.ruleset.combat.allowSurrender = false;
    expect(() => planCombatTurn(state, combat, { actorId: playerId, kind: "surrender" }, new SeedableRandom(3), [], () => undefined)).toThrow(/不允许投降/);
  });
});

describe("死亡与击倒事实", () => {
  it("非致死胜利产生击倒事实，战后恢复1HP而非复活", () => {
    state.world.ruleset.combat.deathEnabled = false;
    state.characters.get(enemyId)!.hp = 1;
    const { combat } = startCombat(state, [playerId], [enemyId], 4);
    const plan = planCombatTurn(state, combat, { actorId: playerId, kind: "attack", targetId: enemyId }, new SeedableRandom(4), [], () => undefined);
    expect(plan.outcome).toBe("won");
    expect(plan.events.some((event) => event.type === "CHARACTER_INCAPACITATED")).toBe(true);
    expect(plan.events.some((event) => event.type === "CHARACTER_DIED")).toBe(false);
    apply(plan.events);
    expect(state.characters.get(enemyId)).toMatchObject({ alive: true, hp: 1, actionState: "idle" });
  });
  it("玩家非致死败北后仍可恢复行动，未参战角色不被恢复", () => {
    state.world.ruleset.combat.deathEnabled = false;
    state.characters.get(playerId)!.hp = 1;
    addNpc("bystander");
    state.characters.get("bystander")!.hp = 0;
    state.characters.get("bystander")!.actionState = "incapacitated";
    const { combat } = startCombat(state, [playerId], [enemyId], 4);
    const plan = planCombatTurn(state, combat, { actorId: playerId, kind: "defend" }, new SeedableRandom(4), [], () => undefined);
    expect(plan.outcome).toBe("lost");
    apply(plan.events);
    expect(state.characters.get(playerId)).toMatchObject({ alive: true, hp: 1, actionState: "idle" });
    expect(state.characters.get("bystander")).toMatchObject({ hp: 0, actionState: "incapacitated" });
  });
  it("新致死伤害有死亡事实，归一化不会重复追加", () => {
    const events = buildDamageEvents(state, playerId, enemyId, 1000, { damageType: "test" });
    expect(events.map((event) => event.type)).toEqual(["DAMAGE_APPLIED", "CHARACTER_DIED"]);
    expect(normalizeDamageEvents(state, events).filter((event) => event.type === "CHARACTER_DIED")).toHaveLength(1);
  });
  it("伤害归一化覆盖调用方伪造mode且可识别同批新角色", () => {
    state.world.ruleset.combat.deathEnabled = false;
    const npc = createNpcCharacter(state.world, state.timelineId, { id: "new-npc", name: "新角色", locationId: state.world.locations[0].id });
    const normalized = normalizeDamageEvents(state, [
      { type: "CHARACTER_SPAWNED", payload: { character: npc }, reason: "加入", importance: "A" },
      { type: "DAMAGE_APPLIED", payload: { targetId: npc.id, amount: 99999, defeatMode: "death" }, reason: "伤害", importance: "B" },
    ]);
    expect(normalized[1].payload.defeatMode).toBe("incapacitated");
    expect(normalized.some((event) => event.type === "CHARACTER_INCAPACITATED")).toBe(true);
  });
  it("先归约增益和治疗，再判定伤害；预演不修改原始状态", () => {
    state.world.ruleset.formulas.maxHp = "10 * constitution";
    const player = state.characters.get(playerId)!;
    player.hp = 100; player.maxHp = 100;
    const before = serializeState(state);
    const normalized = normalizeDamageEvents(state, [
      { type: "STATUS_EFFECT_ADDED", payload: { characterId: playerId, effectId: "vitality", remainingTurns: 2, attributeBonuses: [{ attribute: "constitution", amount: 10 }] }, reason: "增益", importance: "B" },
      { type: "CHARACTER_HEALED", payload: { targetId: playerId, amount: 100 }, reason: "治疗", importance: "B" },
      { type: "DAMAGE_APPLIED", payload: { targetId: playerId, amount: 150 }, reason: "伤害", importance: "B" },
    ]);
    expect(normalized.find(event => event.type === "DAMAGE_APPLIED")?.payload.hpAfter).toBe(50);
    expect(normalized.some(event => event.type === "CHARACTER_DIED")).toBe(false);
    expect(serializeState(state)).toEqual(before);
  });
  it("本人行动使生命上限增益到期后，后续伤害按降低后的生命值判定", () => {
    state.world.ruleset.formulas.maxHp = "10 * constitution";
    const player = state.characters.get(playerId)!;
    player.hp = 100; player.maxHp = 100;
    apply([
      { type: "STATUS_EFFECT_ADDED", payload: { characterId: playerId, effectId: "vitality", remainingTurns: 1, attributeBonuses: [{ attribute: "constitution", amount: 10 }] }, reason: "增益", importance: "B" },
      { type: "CHARACTER_HEALED", payload: { targetId: playerId, amount: 100 }, reason: "治疗", importance: "B" },
    ]);
    const before = serializeState(state);
    const normalized = normalizeDamageEvents(state, [
      { type: "CHARACTER_ACTION_COMPLETED", payload: { characterId: playerId }, reason: "行动", importance: "C" },
      { type: "DAMAGE_APPLIED", payload: { targetId: playerId, amount: 150 }, reason: "伤害", importance: "B" },
    ]);
    expect(normalized.some(event => event.type === "CHARACTER_DIED" && event.payload.characterId === playerId)).toBe(true);
    expect(serializeState(state)).toEqual(before);
  });
  it("归一化对已死亡角色不重复补死亡，未知目标也不接受伪造模式", () => {
    state.characters.get(enemyId)!.alive = false;
    state.characters.get(enemyId)!.hp = 0;
    const damage: ProposedEvent = { type: "DAMAGE_APPLIED", payload: { targetId: enemyId, amount: 1 }, reason: "伤害", importance: "B" };
    expect(normalizeDamageEvents(state, [damage]).filter((event) => event.type === "CHARACTER_DIED")).toHaveLength(0);
    state.world.ruleset.combat.deathEnabled = false;
    const [unknown] = normalizeDamageEvents(state, [{ ...damage, payload: { targetId: "unknown", amount: 1, defeatMode: "death" } }]);
    expect(unknown.payload.defeatMode).toBe("incapacitated");
  });
});
