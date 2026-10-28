/** 主动技能：共享的只读校验与事件规划，世界行动与战斗采用同一入口。 */
import type { CharacterState, GameEvent, ProposedEvent, RandomSource, RuleCondition, SkillDefinition } from "@/types";
import type { GameState } from "./game-state";
import { applyEvent, cloneGameState } from "./game-state";
import { resolveAttack, type CombatRollRecord, type CombatState } from "./combat-engine";
import { buildDamageEvents } from "./combat-events";
import { formulaEvaluator } from "./formula/formula-evaluator";
import { evaluateCondition } from "./quest-engine";

export type SkillTarget = "self" | "ally" | "enemy" | "any";
export interface SkillPreview {
  cost: number;
  resource?: "mp" | "stamina";
  cooldownRemaining: number;
  target: SkillTarget;
  available: boolean;
  reason?: string;
}

export function skillTarget(skill: SkillDefinition): SkillTarget {
  return skill.target ?? (skill.damageMultiplier !== undefined || skill.effects?.some((effect) => effect.kind === "damage") ? "enemy" : "self");
}

export function evaluateSkillAmount(amount: number | string, character: CharacterState, skillLevel: number, rounding: "ceil" | "floor" = "floor"): number {
  const scope = { ...character.finalAttributes, level: character.level, skillLevel };
  if (typeof amount !== "number" && typeof amount !== "string") throw new Error("技能数值必须是数字或公式");
  if (typeof amount === "string") {
    for (const variable of formulaEvaluator.variables(amount)) {
      if (!Object.hasOwn(scope, variable)) throw new Error(`技能公式引用未知变量：${variable}`);
    }
  }
  const value = typeof amount === "number" ? amount : formulaEvaluator.evaluate(amount, scope);
  if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER) throw new Error("技能数值必须为有限的非负数");
  return rounding === "ceil" ? Math.ceil(value) : Math.floor(value);
}

function remainingCooldown(state: GameState, actor: CharacterState, skillId: string): number {
  const learned = actor.skills.find((entry) => entry.skillId === skillId);
  return Math.max(0, learned?.cooldownUntilAction !== undefined
    ? learned.cooldownUntilAction - (actor.actionCount ?? 0)
    : (learned?.cooldownUntilTurn ?? 0) - state.turnCount);
}

function checkedSkill(state: GameState, actorId: string, skillId: string, combat?: CombatState) {
  const actor = state.characters.get(actorId);
  if (!actor?.alive || actor.hp <= 0 || actor.actionState === "incapacitated") throw new Error("角色当前无法施放技能");
  const skill = state.world.skills.find((entry) => entry.id === skillId);
  if (!skill) throw new Error("技能不存在");
  const learned = actor.skills.find((entry) => entry.skillId === skillId);
  if (!learned) throw new Error("尚未学会该技能");
  if (skill.type !== "active") throw new Error("被动技能不能主动施放");
  if (!Number.isInteger(learned.level) || learned.level < 1 || learned.level > skill.maxLevel) throw new Error("已学技能等级非法");
  const cooldown = skill.cooldownTurns ?? 0;
  if (!Number.isSafeInteger(cooldown) || cooldown < 0) throw new Error("技能冷却回合非法");
  const cooldownRemaining = remainingCooldown(state, actor, skillId);
  if (cooldownRemaining > 0) throw new Error(`技能冷却中，需再完成 ${cooldownRemaining} 次本人行动`);
  const effects = skill.effects ?? [];
  if (skill.damageMultiplier === undefined && effects.length === 0) throw new Error("技能尚无可执行效果");
  for (const effect of effects) {
    if (effect.recipient !== undefined && effect.recipient !== "target" && effect.recipient !== "self") throw new Error("技能效果对象非法");
    if (effect.kind === "custom") throw new Error("技能自定义效果尚未支持");
    if (effect.kind === "attributeBonus") {
      if (!effect.temporary) throw new Error("主动技能不支持永久属性成长");
      if (!state.world.attributeDefinitions.some((attribute) => attribute.id === effect.attribute)) throw new Error("技能引用未定义属性");
      if (!Number.isFinite(effect.amount)) throw new Error("技能属性加成非法");
      if (!Number.isSafeInteger(effect.durationTurns) || Number(effect.durationTurns) < 1) throw new Error("临时属性加成必须声明正整数持续回合");
    } else if (effect.kind === "addStatus") {
      if (!effect.effectId || (effect.durationTurns !== undefined && (!Number.isSafeInteger(effect.durationTurns) || effect.durationTurns < 1))) throw new Error("技能状态 ID 或持续回合非法");
    } else if (effect.kind === "removeStatus") {
      if (!effect.effectId) throw new Error("技能状态 ID 不能为空");
    } else evaluateSkillAmount(effect.amount, actor, learned.level);
  }
  if (skill.damageMultiplier !== undefined) {
    // 倍率可以是小数，先校验公式变量，再保留原始求值精度。
    evaluateSkillAmount(skill.damageMultiplier, actor, learned.level);
  }
  if ((skill.damageMultiplier !== undefined || effects.some((effect) => effect.kind === "damage")) && combat?.status !== "active") throw new Error("伤害技能只能在战斗中使用");
  const cost = skill.cost ? evaluateSkillAmount(skill.cost.amount, actor, learned.level, "ceil") : 0;
  if (skill.cost && skill.cost.resource !== "mp" && skill.cost.resource !== "stamina") throw new Error("技能资源类型非法");
  if (skill.cost && actor[skill.cost.resource] < cost) throw new Error(`${skill.cost.resource === "mp" ? "魔力" : "体力"}不足`);
  return { actor, skill, learned, cost, cooldown };
}

export function previewSkill(state: GameState, actorId: string, skillId: string, combat?: CombatState): SkillPreview {
  const definition = state.world.skills.find((entry) => entry.id === skillId);
  const learned = state.characters.get(actorId)?.skills.find((entry) => entry.skillId === skillId);
  const preview: SkillPreview = { cost: 0, resource: definition?.cost?.resource, cooldownRemaining: state.characters.get(actorId) ? remainingCooldown(state, state.characters.get(actorId)!, skillId) : 0, target: definition ? skillTarget(definition) : "self", available: false };
  try {
    const actor = state.characters.get(actorId);
    if (definition?.cost && actor && learned) preview.cost = evaluateSkillAmount(definition.cost.amount, actor, learned.level, "ceil");
    checkedSkill(state, actorId, skillId, combat);
    preview.available = true;
  } catch (error) { preview.reason = (error as Error).message; }
  return preview;
}

function bindCondition(condition: RuleCondition, actorId: string, targetId: string): RuleCondition {
  return Object.fromEntries(Object.entries(condition).map(([key, value]) => [key,
    ["entityId", "subjectId", "targetId"].includes(key) && value === "self" ? actorId :
      ["entityId", "subjectId", "targetId"].includes(key) && value === "target" ? targetId : value,
  ])) as RuleCondition;
}

export function buildInitialSkillLearningEvents(state: GameState, actorId: string): ProposedEvent[] {
  const actor = state.characters.get(actorId);
  if (!actor) throw new Error("学习技能的角色不存在");
  return (state.world.initialSkills ?? []).flatMap((entry) => {
    const definition = state.world.skills.find((skill) => skill.id === entry.skillId);
    if (!definition || !Number.isInteger(entry.level) || entry.level < 1 || entry.level > definition.maxLevel) throw new Error("作者初始技能配置非法");
    if (actor.skills.some((learned) => learned.skillId === entry.skillId)) return [];
    return [{ type: "SKILL_LEARNED", actorId, payload: { characterId: actorId, skillId: entry.skillId, level: entry.level }, reason: "领取作者设定的初始技能", importance: "B" as const }];
  });
}

/** 世界作者显式开放的免费训练；每次仅升一级，并作为普通行动计时。 */
export function buildSkillTrainingEvents(state: GameState, actorId: string, skillId: string): ProposedEvent[] {
  const actor = state.characters.get(actorId);
  const skill = state.world.skills.find((entry) => entry.id === skillId);
  if (!actor?.alive || actor.hp <= 0 || actor.actionState === "incapacitated" || actor.kind !== "player") throw new Error("角色当前无法训练技能");
  if (!skill || skill.type !== "active" || skill.trainable !== true) throw new Error("该技能未开放自由训练");
  const current = actor.skills.find((entry) => entry.skillId === skillId)?.level ?? 0;
  if (!Number.isInteger(skill.maxLevel) || current >= skill.maxLevel) throw new Error("技能已达到等级上限");
  return [{ type: "SKILL_TRAINED", actorId, payload: { characterId: actorId, skillId, level: current + 1 }, reason: `训练 ${skill.name}`, importance: "B" }];
}

export function buildSkillEvents(state: GameState, actorId: string, skillId: string, targetId: string | undefined, random: RandomSource, rolls: CombatRollRecord[], combat?: CombatState): ProposedEvent[] {
  const { actor, skill, learned, cost, cooldown } = checkedSkill(state, actorId, skillId, combat);
  const mode = skillTarget(skill);
  const target = state.characters.get(targetId ?? (mode !== "enemy" ? actorId : ""));
  if (!target?.alive || target.hp <= 0 || target.actionState === "incapacitated") throw new Error("技能目标不存在或无法接受技能");
  if (actor.locationId !== target.locationId) throw new Error("技能目标不在同一地点");
  const self = combat?.status === "active" ? combat.participants.find((participant) => participant.characterId === actorId) : undefined;
  const opponent = combat?.status === "active" ? combat.participants.find((participant) => participant.characterId === target.id) : undefined;
  if (combat?.status === "active" && (!self || !opponent)) throw new Error("技能目标必须是本场战斗参与者");
  const allies = new Set([actorId, ...state.party, ...[...state.characters.values()].filter((character) => character.kind === "player").map((character) => character.id)]);
  const sameSide = self && opponent ? self.side === opponent.side : allies.has(actorId) && allies.has(target.id);
  if ((mode === "self" && target.id !== actorId) || (mode === "ally" && !sameSide) || (mode === "enemy" && (target.id === actorId || sameSide))) throw new Error("技能目标阵营不符合要求");
  for (const condition of skill.requirements ?? []) {
    if (!evaluateCondition(bindCondition(condition, actorId, target.id), state, actorId)) throw new Error("技能前置条件未满足");
  }
  const events: ProposedEvent[] = [];
  const localState = cloneGameState(state);
  const append = (next: ProposedEvent[]): void => {
    for (const event of next) {
      const preview: GameEvent = { ...event, id: `skill-preview-${events.length}`, timelineId: state.timelineId,
        turnId: "skill-preview", seq: 0, targetIds: event.targetIds ?? [], occurredAt: localState.worldTime,
        sourceActionId: "skill-preview", rulesetVersion: localState.rulesetVersion };
      applyEvent(localState, preview);
      events.push(event);
    }
  };
  append([{ type: "SKILL_USED", actorId, targetIds: [target.id], payload: { characterId: actorId, skillId, cooldownUntilAction: (actor.actionCount ?? 0) + cooldown + 1 }, reason: `施放 ${skill.name}`, importance: "B" }]);
  if (cost > 0) append([{ type: "RESOURCE_CONSUMED", actorId, payload: { characterId: actorId, resource: skill.cost!.resource, amount: cost }, reason: `${skill.name} 消耗资源`, importance: "B" }]);
  const appendDamage = (recipientId: string, amount: number, damageType: string): void => {
    if ((localState.characters.get(recipientId)?.hp ?? 0) <= 0) return;
    const guarding = combat?.participants.find((participant) => participant.characterId === recipientId)?.guarding;
    const damage = guarding && amount > 0 ? Math.max(1, Math.floor(amount * 0.5)) : amount;
    append(buildDamageEvents(localState, actorId, recipientId, damage, { damageType, reason: `技能 ${skill.name}`, combatMode: combat?.mode }));
  };
  let missed = false;
  if (skill.damageMultiplier !== undefined) {
    const scope = { ...actor.finalAttributes, level: actor.level, skillLevel: learned.level };
    const multiplier = formulaEvaluator.evaluate(skill.damageMultiplier, scope);
    const guarded = combat?.participants.find((participant) => participant.characterId === target.id)?.guarding;
    const attackEvents = resolveAttack(localState, actorId, target.id, { ...skill, damageMultiplier: String(multiplier) }, random, rolls, { damageMultiplier: guarded ? 0.5 : 1, combatMode: combat?.mode });
    append(attackEvents);
    missed = attackEvents.some((event) => event.type === "DAMAGE_APPLIED" && event.payload.damageType === "miss");
  }
  for (const [index, effect] of (skill.effects ?? []).entries()) {
    // Only effects explicitly assigned to the caster apply after a missed attack.
    // Legacy effects default to the selected target and retain their old behavior.
    if (missed && effect.recipient !== "self") continue;
    const recipientId = effect.recipient === "self" ? actorId : target.id;
    const recipient = localState.characters.get(recipientId)!;
    const common = { actorId, targetIds: [recipientId], reason: `技能 ${skill.name}`, importance: "B" as const };
    if (effect.kind === "damage") appendDamage(recipientId, evaluateSkillAmount(effect.amount, actor, learned.level), effect.damageType ?? skill.name);
    else if (effect.kind === "heal") {
      if (recipient.hp > 0) {
        const amount = evaluateSkillAmount(effect.amount, actor, learned.level);
        append([{ ...common, type: "CHARACTER_HEALED", payload: { targetId: recipientId, amount } }]);
      }
    } else if (effect.kind === "restoreMp" || effect.kind === "restoreStamina") append([{ ...common, type: "RESOURCE_RESTORED", payload: { targetId: recipientId, resource: effect.kind === "restoreMp" ? "mp" : "stamina", amount: evaluateSkillAmount(effect.amount, actor, learned.level) } }]);
    else if (effect.kind === "removeStatus") append([{ ...common, type: "STATUS_EFFECT_REMOVED", payload: { characterId: recipientId, effectId: effect.effectId } }]);
    else if (effect.kind === "addStatus" || effect.kind === "attributeBonus") {
      const payload: Record<string, unknown> = { characterId: recipientId, effectId: effect.kind === "addStatus" ? effect.effectId : `skill:${skill.id}:${index}` };
      if (effect.durationTurns !== undefined) payload.remainingTurns = effect.durationTurns;
      if (recipientId === actorId) payload.skipNextActionTick = true;
      if (effect.kind === "attributeBonus") payload.attributeBonuses = [{ attribute: effect.attribute, amount: Math.trunc(effect.amount) }];
      append([{ ...common, type: "STATUS_EFFECT_ADDED", payload }]);
    }
  }
  return events;
}
