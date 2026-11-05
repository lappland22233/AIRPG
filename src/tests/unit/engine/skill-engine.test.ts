import { describe, expect, it } from "vitest";
import type { GameEvent, ProposedEvent, SkillDefinition } from "@/types";
import { createEmptyState, applyEvents, deserializeState, serializeState } from "@/modules/engine/game-state";
import { createPlayerCharacter, createNpcCharacter } from "@/modules/engine/character-factory";
import { buildSkillEvents, buildInitialSkillLearningEvents, buildSkillTrainingEvents, evaluateSkillAmount, previewSkill } from "@/modules/engine/skill-engine";
import { characterActionCompletedEvent } from "@/modules/engine/skill-events";
import { SeedableRandom } from "@/modules/engine/random-source";
import { startCombat } from "@/modules/engine/combat-engine";
import { buildCoreActionTypes } from "@/modules/engine/core-action-types";
import { testWorld, resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import { GameRuntime } from "@/modules/engine/turn-pipeline";

function fixture(overrides: Partial<SkillDefinition> = {}) {
  const world = testWorld();
  const skill: SkillDefinition = { id: "test-skill", name: "测试治疗", description: "", type: "active", target: "ally", maxLevel: 5, cooldownTurns: 1,
    cost: { resource: "mp", amount: "1.2 + skillLevel" }, effects: [{ kind: "heal", amount: "level + skillLevel + intelligence" }], ...overrides };
  world.skills = [skill]; world.initialSkills = [{ skillId: skill.id, level: 2 }];
  const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "玩家" });
  player.timelineId = "main"; player.level = 3; player.hp = 10;
  const enemy = createNpcCharacter(world, "main", { id: "enemy", name: "对手", locationId: player.locationId });
  state.characters.set(player.id, player); state.characters.set(enemy.id, enemy); state.party = [player.id];
  const random = new SeedableRandom(123);
  const combat = startCombat(state, [player.id], [enemy.id], 123).combat;
  const apply = (proposed: ProposedEvent[]): void => {
    let seq = state.lastEventSeq;
    const events: GameEvent[] = proposed.map((event) => ({ ...event, id: `event-${++seq}`, timelineId: "main", turnId: `turn-${seq}`, seq,
      targetIds: event.targetIds ?? [], occurredAt: 0, sourceActionId: "test-action", rulesetVersion: 1 }));
    applyEvents(state, events);
  };
  return { world, state, player, enemy, skill, random, combat, apply };
}

describe("主动技能统一结算", () => {
  it("显式初始技能进入新角色；缺少名单时不自动学会", () => {
    const f = fixture();
    expect(f.player.skills).toEqual([{ skillId: f.skill.id, level: 2 }]);
    f.world.initialSkills = undefined;
    expect(createPlayerCharacter(f.world, { name: "新人" }).skills).toEqual([]);
  });

  it("旧角色领取只产生学习事件，不自动产生行动计数", () => {
    const f = fixture(); f.player.skills = [];
    const events = buildInitialSkillLearningEvents(f.state, f.player.id);
    expect(events.map((event) => event.type)).toEqual(["SKILL_LEARNED"]);
    f.apply(events);
    expect(f.player.skills).toEqual([{ skillId: f.skill.id, level: 2 }]);
    expect(f.player.actionCount).toBe(0);
    expect(buildInitialSkillLearningEvents(f.state, f.player.id)).toEqual([]);
  });

  it("费用向上取整，效果使用角色等级、技能等级与最终属性", () => {
    const f = fixture();
    const before = f.player.mp;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, []);
    expect(events.find((event) => event.type === "RESOURCE_CONSUMED")?.payload.amount).toBe(4);
    expect(f.player.mp).toBe(before);
    f.apply([...events, characterActionCompletedEvent(f.player.id)]);
    expect(f.player.mp).toBe(before - 4);
    expect(f.player.hp).toBe(10 + 3 + 2 + f.player.finalAttributes.intelligence);
    expect(f.player.actionCount).toBe(1);
  });

  it("冷却1需要另完成一次本人行动；他人行动、快照和刷新不缩短", () => {
    const f = fixture();
    f.apply([...buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, []), characterActionCompletedEvent(f.player.id)]);
    expect(previewSkill(f.state, f.player.id, f.skill.id).cooldownRemaining).toBe(1);
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, [])).toThrow(/冷却/);
    f.apply([characterActionCompletedEvent(f.enemy.id)]);
    const restored = deserializeState(serializeState(f.state), f.world, "main");
    expect(previewSkill(restored, f.player.id, f.skill.id).cooldownRemaining).toBe(1);
    f.apply([characterActionCompletedEvent(f.player.id)]);
    expect(previewSkill(f.state, f.player.id, f.skill.id).available).toBe(true);
  });

  it("冷却0可在下一次行动再次施放", () => {
    const f = fixture({ cooldownTurns: 0 });
    f.apply([...buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, []), characterActionCompletedEvent(f.player.id)]);
    expect(previewSkill(f.state, f.player.id, f.skill.id).available).toBe(true);
  });

  it("旧turnCount冷却由首次本人行动显式转换，preview保持只读", () => {
    const f = fixture();
    f.state.turnCount = 10;
    f.player.skills[0].cooldownUntilTurn = 12;
    expect(previewSkill(f.state, f.player.id, f.skill.id).cooldownRemaining).toBe(2);
    expect(f.player.skills[0].cooldownUntilAction).toBeUndefined();
    f.apply([characterActionCompletedEvent(f.player.id)]);
    expect(f.player.skills[0].cooldownUntilAction).toBe(2);
    expect(previewSkill(f.state, f.player.id, f.skill.id).cooldownRemaining).toBe(1);
    f.apply([characterActionCompletedEvent(f.player.id)]);
    expect(previewSkill(f.state, f.player.id, f.skill.id).available).toBe(true);
  });

  it.each([
    ["未学", (f: ReturnType<typeof fixture>) => { f.player.skills = []; }],
    ["被动", (f: ReturnType<typeof fixture>) => { f.skill.type = "passive"; }],
    ["等级", (f: ReturnType<typeof fixture>) => { f.player.skills[0].level = 999; }],
    ["资源", (f: ReturnType<typeof fixture>) => { f.player.mp = 0; }],
    ["无效果", (f: ReturnType<typeof fixture>) => { f.skill.effects = []; }],
    ["custom", (f: ReturnType<typeof fixture>) => { f.skill.effects = [{ kind: "custom", effectId: "unknown" }]; }],
    ["永久成长", (f: ReturnType<typeof fixture>) => { f.skill.effects = [{ kind: "attributeBonus", attribute: "strength", amount: 2, temporary: false }]; }],
    ["无持续时间", (f: ReturnType<typeof fixture>) => { f.skill.effects = [{ kind: "attributeBonus", attribute: "strength", amount: 2, temporary: true }]; }],
    ["未定义变量", (f: ReturnType<typeof fixture>) => { f.skill.cost!.amount = "typo + 1"; }],
    ["负数", (f: ReturnType<typeof fixture>) => { f.skill.cost!.amount = -1; }],
    ["非有限", (f: ReturnType<typeof fixture>) => { f.skill.cost!.amount = "1000 ^ 1000"; }],
  ])("%s校验失败时不消耗资源、随机数或改变状态", (_label, mutate) => {
    const f = fixture(); mutate(f);
    const before = JSON.stringify(serializeState(f.state)); const seed = f.random.snapshot();
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, [])).toThrow();
    expect(JSON.stringify(serializeState(f.state))).toBe(before);
    expect(f.random.snapshot()).toBe(seed);
  });

  it("敌方、远处、死亡和前置条件目标被拒绝", () => {
    const f = fixture();
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat)).toThrow(/阵营/);
    f.skill.target = "enemy"; f.enemy.locationId = "elsewhere";
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat)).toThrow(/地点/);
    f.enemy.locationId = f.player.locationId; f.enemy.alive = false;
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat)).toThrow(/目标/);
    f.enemy.alive = true; f.skill.target = "self";
    f.skill.requirements = [{ kind: "attribute", entityId: "self", attribute: "strength", op: ">", value: 999 }];
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, [])).toThrow(/前置/);
  });

  it("结束的战斗不覆盖当前队伍阵营，进行中的战斗仍使用战斗阵营", () => {
    const f = fixture();
    f.state.party.push(f.enemy.id);
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat)).toThrow(/阵营/);
    f.combat.status = "won";
    expect(buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat)
      .some(event => event.type === "CHARACTER_HEALED" && event.payload.targetId === f.enemy.id)).toBe(true);
    f.state.party = [f.player.id];
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat)).toThrow(/阵营/);
  });

  it("临时加成按来源撤销，刷新不叠层，施法本次不扣持续时间", () => {
    const f = fixture({ cooldownTurns: 0, effects: [{ kind: "attributeBonus", attribute: "strength", amount: 3, temporary: true, durationTurns: 2 }] });
    f.player.temporaryBonuses.strength = 2;
    const cast = () => f.apply([...buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, []), characterActionCompletedEvent(f.player.id)]);
    cast(); expect(f.player.temporaryBonuses.strength).toBe(5);
    expect(f.player.statusEffects[0].remainingTurns).toBe(2);
    cast(); expect(f.player.temporaryBonuses.strength).toBe(5);
    f.apply([characterActionCompletedEvent(f.player.id)]); expect(f.player.statusEffects[0].remainingTurns).toBe(1);
    f.apply([characterActionCompletedEvent(f.player.id)]); expect(f.player.statusEffects).toEqual([]);
    expect(f.player.temporaryBonuses.strength).toBe(2);
  });

  it("同一技能先提升生命上限并治疗后再受伤时，按更新后的生命值判定", () => {
    const f = fixture({ target: "self", cooldownTurns: 0, cost: undefined, effects: [
      { kind: "attributeBonus", attribute: "constitution", amount: 10, temporary: true, durationTurns: 2 },
      { kind: "heal", amount: 100 }, { kind: "damage", amount: 150 },
    ] });
    f.world.ruleset.formulas.maxHp = "10 * constitution";
    f.player.maxHp = 100; f.player.hp = 100;
    const before = serializeState(f.state);
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, [], f.combat);
    expect(events.find(event => event.type === "DAMAGE_APPLIED")?.payload.hpAfter).toBe(50);
    expect(events.some(event => event.type === "CHARACTER_DIED")).toBe(false);
    expect(serializeState(f.state)).toEqual(before);
    f.apply(events);
    expect(f.player).toMatchObject({ maxHp: 200, hp: 50, alive: true });
  });

  it("状态增删可恢复；旧0和缺省持续时间的记录不被重新解释为到期", () => {
    const f = fixture({ effects: [{ kind: "addStatus", effectId: "focus", durationTurns: 1 }] });
    f.apply([...buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, []), characterActionCompletedEvent(f.player.id)]);
    f.player.statusEffects.push({ effectId: "legacy", sourceEventId: "old", remainingTurns: 0 }, { effectId: "permanent", sourceEventId: "old" });
    f.apply([characterActionCompletedEvent(f.player.id)]);
    expect(f.player.statusEffects.map((effect) => effect.effectId)).toEqual(["legacy", "permanent"]);
    f.skill.effects = [{ kind: "removeStatus", effectId: "legacy" }];
    f.apply(buildSkillEvents(f.state, f.player.id, f.skill.id, undefined, f.random, []));
    expect(f.player.statusEffects.map((effect) => effect.effectId)).toEqual(["permanent"]);
  });

  it("攻击技能仅战斗中可用；未命中照常消耗并进入冷却", () => {
    const f = fixture({ target: "enemy", damageMultiplier: "1 + skillLevel / 2", effects: [] });
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [])).toThrow(/战斗/);
    f.random.next = () => 0.999;
    const before = f.player.mp;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat);
    expect(events.find((event) => event.type === "DAMAGE_APPLIED")?.payload.amount).toBe(0);
    f.apply([...events, characterActionCompletedEvent(f.player.id)]);
    expect(f.player.mp).toBe(before - 4);
    expect(previewSkill(f.state, f.player.id, f.skill.id, f.combat).cooldownRemaining).toBe(1);
  });

  it.each([false, true])("倍率攻击命中=%s 时只在命中后应用目标效果，但始终应用施法者效果", (hit) => {
    const f = fixture({ target: "enemy", cost: undefined, damageMultiplier: "1", effects: [
      { kind: "damage", amount: 4 },
      { kind: "addStatus", effectId: "marked", recipient: "target" },
      { kind: "heal", amount: 3, recipient: "self" },
      { kind: "restoreMp", amount: 3, recipient: "self" },
      { kind: "addStatus", effectId: "focus", recipient: "self" },
    ] });
    f.world.ruleset.formulas.damage = "1";
    f.random.next = () => hit ? 0 : 0.999;
    f.player.mp = 1;
    const originalHp = f.enemy.hp;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat);
    expect(events.some(event => event.type === "STATUS_EFFECT_ADDED" && event.payload.effectId === "marked")).toBe(hit);
    expect(events.some(event => event.type === "STATUS_EFFECT_ADDED" && event.payload.effectId === "focus")).toBe(true);
    f.apply(events);
    expect(f.enemy.hp).toBe(hit ? originalHp - 5 : originalHp);
    expect(f.player.hp).toBe(13);
    expect(f.player.mp).toBe(4);
  });

  it("直接伤害遵循防御及非致死击倒，并留下明确击败事件", () => {
    const f = fixture({ target: "enemy", cost: undefined, effects: [{ kind: "damage", amount: 1000 }] });
    f.world.ruleset.combat.deathEnabled = false; f.combat.participants[1].guarding = true;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat);
    expect(events.find((event) => event.type === "DAMAGE_APPLIED")?.payload).toMatchObject({ amount: 500, defeatMode: "incapacitated" });
    expect(events.some((event) => event.type === "CHARACTER_INCAPACITATED")).toBe(true);
    expect(events.some((event) => event.type === "CHARACTER_DIED")).toBe(false);
  });

  it("旧attack(skillId)同样调用完整守卫，不能走免费倍率旁路", () => {
    const f = fixture({ target: "enemy", damageMultiplier: "2", effects: [] }); f.player.skills = [];
    const attack = buildCoreActionTypes().find((definition) => definition.type === "attack")!;
    const context: Parameters<typeof attack.execute>[1] = {
      worldId: f.world.id, timelineId: "main", rulesetVersion: 1, gameState: f.state, random: f.random, combat: f.combat,
      readState: {
        getCharacter: (id) => f.state.characters.get(id), getQuest: (id) => f.state.quests.get(id), listCharacters: () => [...f.state.characters.values()],
        hasKnowledge: () => false, getWorldTime: () => f.state.worldTime, getTurnCount: () => f.state.turnCount, getRulesetVersion: () => f.state.rulesetVersion,
      },
    };
    expect(() => attack.execute({ actorId: f.player.id, targetIds: [f.enemy.id], parameters: { skillId: f.skill.id } }, context)).toThrow(/尚未学会/);
  });

  it.each([
    ["sparring", true, "CHARACTER_INCAPACITATED"],
    ["lethal", false, "CHARACTER_DIED"],
  ] as const)("技能伤害服从本场战斗模式 %s 而非世界默认", (mode, worldDeathEnabled, expected) => {
    const f = fixture({ target: "enemy", cost: undefined, effects: [{ kind: "damage", amount: 1000 }] });
    f.world.ruleset.combat.deathEnabled = worldDeathEnabled;
    f.combat.mode = mode;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat);
    expect(events.some((event) => event.type === expected)).toBe(true);
    expect(events.find((event) => event.type === "DAMAGE_APPLIED")?.payload.defeatMode).toBe(mode === "lethal" ? "death" : "incapacitated");
  });

  it.each(["sparring", "lethal"] as const)("攻击倍率技能预演遵从 %s 结果", (mode) => {
    const f = fixture({ target: "enemy", cost: undefined, effects: [], damageMultiplier: "1" });
    f.world.ruleset.combat.deathEnabled = mode === "sparring";
    f.world.ruleset.formulas.damage = "1000";
    f.combat.mode = mode; f.random.next = () => 0;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat);
    expect(events.some((event) => event.type === (mode === "sparring" ? "CHARACTER_INCAPACITATED" : "CHARACTER_DIED"))).toBe(true);
  });

  it("任意目标可对同地点 NPC 使用援助，效果可分别作用于目标与施法者", () => {
    const f = fixture({ target: "any", cost: undefined, cooldownTurns: 0, effects: [
      { kind: "heal", amount: 5 }, { kind: "restoreMp", amount: 3, recipient: "self" },
      { kind: "addStatus", effectId: "focus", durationTurns: 2, recipient: "self" },
    ] });
    f.enemy.hp = 10; f.player.mp = 1;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, []);
    f.apply([...events, characterActionCompletedEvent(f.player.id)]);
    expect(f.enemy.hp).toBe(15);
    expect(f.player.mp).toBe(4);
    expect(f.player.statusEffects.find((status) => status.effectId === "focus")?.remainingTurns).toBe(2);
    expect(f.enemy.statusEffects).toEqual([]);
    f.enemy.locationId = "elsewhere";
    expect(() => buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [])).toThrow(/地点/);
  });

  it("伤害敌人的技能可同时恢复施法者资源，按双方分别结算", () => {
    const f = fixture({ target: "enemy", cost: undefined, effects: [
      { kind: "damage", amount: 4 }, { kind: "heal", amount: 3, recipient: "self" },
    ] });
    const enemyHp = f.enemy.hp;
    const events = buildSkillEvents(f.state, f.player.id, f.skill.id, f.enemy.id, f.random, [], f.combat);
    f.apply(events);
    expect(f.enemy.hp).toBe(enemyHp - 4);
    expect(f.player.hp).toBe(13);
  });

  it("自由训练必须由作者开启，仅逐级提升，达到上限后拒绝", () => {
    const f = fixture({ trainable: true, maxLevel: 3 });
    f.player.skills = [];
    f.apply(buildSkillTrainingEvents(f.state, f.player.id, f.skill.id));
    f.apply(buildSkillTrainingEvents(f.state, f.player.id, f.skill.id));
    f.apply(buildSkillTrainingEvents(f.state, f.player.id, f.skill.id));
    expect(f.player.skills[0].level).toBe(3);
    expect(() => buildSkillTrainingEvents(f.state, f.player.id, f.skill.id)).toThrow(/上限/);
    expect(() => f.apply([{ type: "SKILL_TRAINED", actorId: f.player.id, payload: { characterId: f.player.id, skillId: f.skill.id, level: 4 }, reason: "损坏的事件", importance: "B" }])).toThrow(/等级非法/);
    f.skill.trainable = false;
    expect(() => buildSkillTrainingEvents(f.state, f.player.id, f.skill.id)).toThrow(/未开放/);
  });

  it("真实行动训练计入回合，刷新后保存等级与技能效果", async () => {
    await resetDatabase();
    const f = fixture({ trainable: true }); f.world.initialSkills = [];
    const runtime = await startTemplateWorld(f.world); const actorId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "train_skill", actorId, parameters: { skillId: f.skill.id } });
    await runtime.submit({ type: "train_skill", actorId, parameters: { skillId: f.skill.id } });
    const loaded = await GameRuntime.load(f.world.id, runtime.timelineId);
    expect(loaded!.getPlayer()!.skills.find((entry) => entry.skillId === f.skill.id)?.level).toBe(2);
    expect(loaded!.getState().turnCount).toBe(2);
  });

  it("合法公式保留技能等级，并按用途取整", () => {
    const f = fixture();
    expect(evaluateSkillAmount("level + skillLevel / 2 + 0.1", f.player, 2, "ceil")).toBe(5);
    expect(evaluateSkillAmount("level + skillLevel / 2 + 0.1", f.player, 2)).toBe(4);
  });

  it("真实事务中重复actionId不重复扣费，加载后冷却和行动数一致", async () => {
    await resetDatabase();
    const f = fixture();
    const runtime = await startTemplateWorld(f.world);
    const actorId = runtime.getPlayer()!.id;
    const before = runtime.getPlayer()!.mp;
    const request = { type: "use_skill", actorId, parameters: { skillId: f.skill.id }, actionId: "skill-once", turnId: "skill-turn" };
    await runtime.submit(request);
    await runtime.submit(request);
    expect(runtime.getPlayer()!.mp).toBe(before - 4);
    expect(runtime.getPlayer()!.actionCount).toBe(1);
    const loaded = await GameRuntime.load(f.world.id, runtime.timelineId);
    expect(loaded!.getPlayer()!.mp).toBe(before - 4);
    expect(loaded!.getPlayer()!.actionCount).toBe(1);
    expect(previewSkill(loaded!.getState(), actorId, f.skill.id).cooldownRemaining).toBe(1);
    await expect(loaded!.submit({ type: "use_skill", actorId, parameters: { skillId: f.skill.id } })).rejects.toThrow(/冷却/);
  });

  it("被动技能属性加成在习得与训练后正确计入角色最终属性", () => {
    const f = fixture();
    const passiveSkill: SkillDefinition = {
      id: "iron-body",
      name: "钢筋铁骨",
      description: "体质大幅增强",
      type: "passive",
      maxLevel: 5,
      effects: [
        { kind: "attributeBonus", attribute: "constitution", amount: 5, temporary: false },
      ],
    };
    f.world.skills.push(passiveSkill);
    const baseCon = f.player.finalAttributes.constitution;

    // 习得被动技能 1 级 (+5 体质)
    f.apply([{
      type: "SKILL_LEARNED",
      actorId: f.player.id,
      payload: { characterId: f.player.id, skillId: passiveSkill.id, level: 1 },
      reason: "领悟被动特技",
      importance: "B",
    }]);

    expect(f.player.finalAttributes.constitution).toBe(baseCon + 5);

    // 训练被动技能至 2 级 (+10 体质)
    f.apply([{
      type: "SKILL_TRAINED",
      actorId: f.player.id,
      payload: { characterId: f.player.id, skillId: passiveSkill.id, level: 2 },
      reason: "提升被动特技",
      importance: "B",
    }]);

    expect(f.player.finalAttributes.constitution).toBe(baseCon + 10);
  });
});
