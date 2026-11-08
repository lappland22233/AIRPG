/**
 * 战斗引擎：回合制。命中/暴击/伤害全部走规则公式 + 可注入随机源，
 * 每次判定记录随机结果（种子可复现）。
 */

import { uuid } from "@/db/uuid";
import type { ProposedEvent, RandomSource, SkillDefinition } from "@/types";
import type { CharacterState } from "@/types/character";
import type { GameState } from "./game-state";
import { computeDerivedStats } from "./attribute-calculator";
import { EngineRuleError } from "./inventory-engine";
import { buildLootEvents } from "./loot-engine";
import { formulaEvaluator } from "./formula/formula-evaluator";
import { SeedableRandom } from "./random-source";
import { buildCombatRecoveryEvents, buildDamageEvents, canFight } from "./combat-events";
import type { CombatMode, CombatantState, CombatState } from "@/types/combat-session";

export type { CombatantState, CombatState } from "@/types/combat-session";

export type CombatSide = "party" | "enemy";

/** 防御姿态的伤害倍率（回合制常见设定：防御后本回合受到的伤害减半） */
export const GUARD_DAMAGE_MULTIPLIER = 0.5;

export interface CombatRollRecord {
  purpose: string;
  value: number;
  stateBefore: number;
}

export function actionPointsPerTurn(state: GameState): number {
  const configured = state.world.ruleset.combat.actionPointsPerTurn;
  if (!Number.isInteger(configured) || configured < 1) throw new EngineRuleError("每回合行动点必须为正整数");
  return configured;
}

/** 开始战斗：行动顺序整场固定，随机先攻与后续攻击共用随机状态。 */
export function startCombat(
  state: GameState,
  partyIds: string[],
  enemyIds: string[],
  seed: number,
  mode?: CombatMode,
  options?: { positions?: Record<string, "front" | "back"> },
): {
  combat: CombatState;
  events: ProposedEvent[];
  randomState: number;
} {
  const participants: CombatantState[] = [];
  const ap = actionPointsPerTurn(state);
  for (const id of [...partyIds, ...enemyIds]) {
    const c = state.characters.get(id);
    if (!c) throw new EngineRuleError(`战斗参与者不存在：${id}`);
    if (!canFight(c)) throw new EngineRuleError(`${c.name} 已倒下，无法参战`);
    const con = c.finalAttributes.constitution ?? 10;
    const postureMax = 50 + con * 5;
    const position = options?.positions?.[id] ?? c.combatPosition ?? "front";
    participants.push({
      characterId: id,
      side: partyIds.includes(id) ? "party" : "enemy",
      hp: c.hp,
      actionPoints: ap,
      position,
      postureMax,
      postureCurrent: postureMax,
      isStaggered: false,
      staggerTurnsRemaining: 0,
    });
  }
  const speedOf = (id: string): number => state.characters.get(id)?.finalAttributes.agility ?? 0;
  const random = new SeedableRandom(seed);
  let turnOrder = participants.map((p) => p.characterId);
  if (state.world.ruleset.combat.turnOrder === "alternating") {
    turnOrder = [];
    for (let index = 0; index < Math.max(partyIds.length, enemyIds.length); index += 1) {
      if (partyIds[index]) turnOrder.push(partyIds[index]);
      if (enemyIds[index]) turnOrder.push(enemyIds[index]);
    }
  } else {
    const initiative = new Map(turnOrder.map((id) => [id, speedOf(id) + (state.world.ruleset.combat.turnOrder === "initiative_roll" ? random.int(1, 20) : 0)]));
    turnOrder.sort((a, b) => initiative.get(b)! - initiative.get(a)!);
  }
  const combat: CombatState = {
    id: uuid(),
    worldId: state.worldId,
    timelineId: state.timelineId,
    participants,
    turnOrder,
    currentIndex: 0,
    round: 1,
    status: "active",
    ...(mode ? { mode } : {}),
    commandSequence: 0,
    seed,
    startedAt: state.worldTime,
  };
  const events: ProposedEvent[] = [
    {
      type: "COMBAT_STARTED",
      payload: { combatId: combat.id, participants: participants.map((p) => p.characterId), round: 1, ...(combat.mode ? { mode: combat.mode } : {}) },
      reason: combat.mode === "sparring" ? "点到为止的比试开始" : combat.mode === "lethal" ? "生死战开始" : "战斗开始",
      importance: "A",
    },
  ];
  for (const p of participants) {
    const char = state.characters.get(p.characterId);
    if (!char?.skills) continue;
    for (const learned of char.skills) {
      const def = state.world.skills.find((s) => s.id === learned.skillId);
      if (!def || def.type !== "passive" || !def.effects) continue;
      for (const eff of def.effects) {
        if (eff.kind === "addStatus" && eff.effectId) {
          events.push({
            type: "STATUS_EFFECT_ADDED",
            actorId: p.characterId,
            payload: {
              characterId: p.characterId,
              effectId: eff.effectId,
              remainingTurns: eff.durationTurns ?? 3,
            },
            reason: `触发被动特技【${def.name}】`,
            importance: "B",
          });
        }
      }
    }
  }
  return { combat, events, randomState: random.snapshot() };
}

/** 攻击结算：命中 → 暴击 → 伤害（公式见世界规则集） */
export function resolveAttack(
  state: GameState,
  attackerId: string,
  defenderId: string,
  skill: SkillDefinition | undefined,
  random: RandomSource,
  rolls: CombatRollRecord[],
  options: {
    damageMultiplier?: number;
    hitModifier?: number;
    combatMode?: CombatMode;
    element?: "fire" | "water" | "lightning" | "oil" | "ice" | "physical";
  } = {},
): ProposedEvent[] {
  const attacker = state.characters.get(attackerId);
  const defender = state.characters.get(defenderId);
  if (!attacker || !defender) throw new EngineRuleError("攻击者或防御者不存在");
  if (!canFight(attacker)) throw new EngineRuleError(`${attacker.name} 已倒下，无法攻击`);
  if (!canFight(defender)) throw new EngineRuleError(`${defender.name} 已倒下`);

  const ruleset = state.world.ruleset;
  const attackerStats = computeDerivedStats(attacker.finalAttributes, ruleset, { attack: 0, defense: 0 });
  const defenderStats = computeDerivedStats(defender.finalAttributes, ruleset, { attack: 0, defense: 0 });
  const skillMultiplier = skill?.damageMultiplier ? formulaEvaluator.evaluate(skill.damageMultiplier, {
    ...attacker.finalAttributes, level: attacker.level, skillLevel: attacker.skills.find((learned) => learned.skillId === skill.id)?.level ?? 1,
  }) : 1;

  const hitChance = Math.min(
    98,
    Math.max(20, formulaEvaluator.evaluate(ruleset.formulas.hitChance, {
      attackerAgility: attacker.finalAttributes.agility,
      defenderAgility: defender.finalAttributes.agility,
    }) + (options.hitModifier ?? 0)),
  );
  const weaponInstId = attacker.equipment["weapon"] ?? attacker.equipment["main_hand"] ?? attacker.equipment["mainHand"];
  const durabilityEvents: ProposedEvent[] = [];
  if (weaponInstId) {
    const weapon = state.itemInstances.get(weaponInstId);
    if (weapon && weapon.durability !== undefined && weapon.durability > 0) {
      durabilityEvents.push({
        type: "ITEM_DURABILITY_CHANGED",
        actorId: attackerId,
        targetIds: [attackerId],
        payload: {
          itemInstanceId: weaponInstId,
          durabilityBefore: weapon.durability,
          durabilityAfter: Math.max(0, weapon.durability - 1),
          reason: "战斗造成武器磨损",
        },
        reason: "武器磨损",
        importance: "C",
      });
    }
  }

  const hitRoll = random.next();
  rolls.push({ purpose: "hitChance", value: hitRoll, stateBefore: random.snapshot() });
  if (hitRoll * 100 > hitChance) {
    const missEvents = buildDamageEvents(state, attackerId, defenderId, 0, { damageType: "miss", reason: "未命中", combatMode: options.combatMode });
    const missPassiveEvents: ProposedEvent[] = [];
    // 检查 defender 是否有 onDodge 反击特技
    const dodgePassive = defender.skills.find((s) => s.skillId.includes("dodge") || s.skillId.includes("shadow_counter"));
    if (dodgePassive) {
      missPassiveEvents.push({
        type: "REACTIVE_PASSIVE_TRIGGERED",
        actorId: defenderId,
        targetIds: [attackerId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          characterId: defenderId,
          triggerHook: "onDodge",
          passiveSkillId: dodgePassive.skillId,
          effectDetail: `${defender.name} 闪避成功，触发「影袭反击」姿态！`,
        },
        reason: "闪避触发反应特技",
        importance: "B",
      });
    }
    return [...missEvents, ...durabilityEvents, ...missPassiveEvents];
  }

  const critRoll = random.next();
  rolls.push({ purpose: "critChance", value: critRoll, stateBefore: random.snapshot() });
  const combatParticipant = state.combatSession?.participants.find((p) => p.characterId === defenderId);
  const isStaggered = combatParticipant?.isStaggered === true;
  const crit = isStaggered || (critRoll < ruleset.formulas.critChance);
  const baseDamage = formulaEvaluator.evaluate(ruleset.formulas.damage, {
    attack: attackerStats.attack,
    defense: isStaggered ? 0 : defenderStats.defense,
    skillMultiplier: crit ? skillMultiplier * ruleset.formulas.critMultiplier * (isStaggered ? 1.5 : 1) : skillMultiplier,
  });
  const multiplier = options.damageMultiplier ?? 1;
  const damage = Math.max(1, Math.floor(baseDamage * multiplier));
  const damageEvents = buildDamageEvents(state, attackerId, defenderId, damage, {
    damageType: skill?.name ?? "普通攻击", crit, reason: crit ? `暴击命中（${damage}）` : `命中（${damage}）`, combatMode: options.combatMode,
  });

  const postureEvents: ProposedEvent[] = [];
  if (combatParticipant && damage > 0) {
    const curPosture = combatParticipant.postureCurrent ?? combatParticipant.postureMax ?? 50;
    if (isStaggered) {
      const recovered = Math.floor((combatParticipant.postureMax ?? 50) * 0.5);
      combatParticipant.isStaggered = false;
      combatParticipant.postureCurrent = recovered;
      postureEvents.push({
        type: "COMBAT_POSTURE_CHANGED",
        actorId: attackerId,
        targetIds: [defenderId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          targetId: defenderId,
          postureBefore: 0,
          postureAfter: recovered,
          isStaggered: false,
        },
        reason: `${defender.name} 承受重击后脱离失衡状态，架势恢复至 50%`,
        importance: "B",
      });
    } else {
      const postureDamage = Math.max(5, Math.floor(damage * 0.5) + Math.floor((attacker.finalAttributes.strength ?? 10) * 0.4));
      const nextPosture = Math.max(0, curPosture - postureDamage);
      const nowStaggered = nextPosture <= 0;
      combatParticipant.postureCurrent = nextPosture;
      combatParticipant.isStaggered = nowStaggered;
      if (nowStaggered) {
        postureEvents.push({
          type: "COMBAT_POSTURE_CHANGED",
          actorId: attackerId,
          targetIds: [defenderId],
          payload: {
            combatId: state.combatSession?.id ?? "",
            targetId: defenderId,
            postureBefore: curPosture,
            postureAfter: nextPosture,
            isStaggered: true,
          },
          reason: `${defender.name} 架势被破，进入失衡瘫痪状态！`,
          importance: "B",
        });
      }
    }
  }

  // 元素连锁反应矩阵
  const elementalEvents: ProposedEvent[] = [];
  const incomingElement = options.element ?? (skill as any)?.element ?? "physical";
  if (combatParticipant && damage > 0) {
    const curElements = combatParticipant.elements ?? [];
    if (curElements.includes("oil") && incomingElement === "fire") {
      // 爆燃反应 (Blaze Explosion)：造成 2.5 倍暴击伤害并附加灼烧
      const bonusDamage = Math.floor(damage * 1.5);
      combatParticipant.elements = curElements.filter((e) => e !== "oil");
      combatParticipant.elements.push("fire");
      elementalEvents.push({
        type: "ELEMENTAL_REACTION_OCCURRED",
        actorId: attackerId,
        targetIds: [defenderId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          targetId: defenderId,
          reactionType: "blaze_explosion",
          sourceElements: ["oil", "fire"],
          bonusDamage,
          appliedStatus: "burn",
        },
        reason: "油污遇烈火引发【爆燃 (Blaze Explosion)】！造成爆发火系伤害",
        importance: "A",
      });
      elementalEvents.push(
        ...buildDamageEvents(state, attackerId, defenderId, bonusDamage, {
          damageType: "fire",
          crit: true,
          reason: `爆燃连锁额外伤害（${bonusDamage}）`,
          combatMode: options.combatMode,
        }),
      );
    } else if (curElements.includes("water") && incomingElement === "lightning") {
      // 感电反应 (Electrocute)：额外雷电真实伤害
      const bonusDamage = 20;
      combatParticipant.elements = curElements.filter((e) => e !== "water");
      elementalEvents.push({
        type: "ELEMENTAL_REACTION_OCCURRED",
        actorId: attackerId,
        targetIds: [defenderId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          targetId: defenderId,
          reactionType: "electrocute",
          sourceElements: ["water", "lightning"],
          bonusDamage,
        },
        reason: "水湿遇雷引发【感电扩散 (Electrocute)】！电弧扩散贯穿受创",
        importance: "A",
      });
      elementalEvents.push(
        ...buildDamageEvents(state, attackerId, defenderId, bonusDamage, {
          damageType: "lightning",
          crit: false,
          reason: `感电跳跃雷系伤害（${bonusDamage}）`,
          combatMode: options.combatMode,
        }),
      );
    } else if (curElements.includes("ice") && incomingElement === "physical") {
      // 碎裂反应 (Shatter)：物理爆发伤害并扣减 50% 架势
      const bonusDamage = damage;
      combatParticipant.elements = curElements.filter((e) => e !== "ice");
      combatParticipant.postureCurrent = Math.floor((combatParticipant.postureCurrent ?? 50) * 0.5);
      elementalEvents.push({
        type: "ELEMENTAL_REACTION_OCCURRED",
        actorId: attackerId,
        targetIds: [defenderId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          targetId: defenderId,
          reactionType: "shatter",
          sourceElements: ["ice", "physical"],
          bonusDamage,
        },
        reason: "重击碎冰引发【碎裂 (Shatter)】！冰晶粉碎造成爆发伤害并割裂架势",
        importance: "A",
      });
      elementalEvents.push(
        ...buildDamageEvents(state, attackerId, defenderId, bonusDamage, {
          damageType: "physical",
          crit: true,
          reason: `碎裂爆发物理真实伤害（${bonusDamage}）`,
          combatMode: options.combatMode,
        }),
      );
    } else if (curElements.includes("water") && incomingElement === "ice") {
      // 深度冻结 (Deep Freeze)：转化为 frozen 并失衡瘫痪
      combatParticipant.elements = ["ice"];
      combatParticipant.isStaggered = true;
      elementalEvents.push({
        type: "ELEMENTAL_REACTION_OCCURRED",
        actorId: attackerId,
        targetIds: [defenderId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          targetId: defenderId,
          reactionType: "deep_freeze",
          sourceElements: ["water", "ice"],
          bonusDamage: 0,
          appliedStatus: "frozen",
        },
        reason: "冰霜冻结水湿引发【深度冻结 (Deep Freeze)】！目标被坚冰封锁陷入瘫痪",
        importance: "A",
      });
    } else if (incomingElement !== "physical" && !curElements.includes(incomingElement)) {
      curElements.push(incomingElement);
      combatParticipant.elements = curElements;
    }
  }

  // 反应式被动特技管道
  const passiveEvents: ProposedEvent[] = [];
  if (damage > 0) {
    // onTakeDamage 荆棘反伤
    const thornsSkill = defender.skills.find((s) => s.skillId.includes("thorns") || s.skillId.includes("spikes"));
    if (thornsSkill) {
      const reflectDamage = Math.max(1, Math.floor(damage * 0.25));
      passiveEvents.push({
        type: "REACTIVE_PASSIVE_TRIGGERED",
        actorId: defenderId,
        targetIds: [attackerId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          characterId: defenderId,
          triggerHook: "onTakeDamage",
          passiveSkillId: thornsSkill.skillId,
          effectDetail: `反弹 ${reflectDamage} 点伤害`,
        },
        reason: `${defender.name} 尖刺护甲受击反弹伤害`,
        importance: "B",
      });
      passiveEvents.push(
        ...buildDamageEvents(state, defenderId, attackerId, reflectDamage, {
          damageType: "thorns",
          crit: false,
          reason: `受击反弹伤害（${reflectDamage}）`,
          combatMode: options.combatMode,
        }),
      );
    }

    // onLowHp 濒死狂暴
    const hpAfter = Math.max(0, defender.hp - damage);
    if (hpAfter > 0 && hpAfter / Math.max(1, defender.maxHp) <= 0.3) {
      const rageSkill = defender.skills.find((s) => s.skillId.includes("rage") || s.skillId.includes("berserk"));
      if (rageSkill) {
        passiveEvents.push({
          type: "REACTIVE_PASSIVE_TRIGGERED",
          actorId: defenderId,
          targetIds: [defenderId],
          payload: {
            combatId: state.combatSession?.id ?? "",
            characterId: defenderId,
            triggerHook: "onLowHp",
            passiveSkillId: rageSkill.skillId,
            effectDetail: "生命低于 30%，进入狂怒状态！",
          },
          reason: "濒死触发狂战士之怒",
          importance: "A",
        });
      }
    }
  }

  // onCriticalHit 暴击势能
  if (crit) {
    const critSkill = attacker.skills.find((s) => s.skillId.includes("crit") || s.skillId.includes("momentum"));
    if (critSkill) {
      passiveEvents.push({
        type: "REACTIVE_PASSIVE_TRIGGERED",
        actorId: attackerId,
        targetIds: [attackerId],
        payload: {
          combatId: state.combatSession?.id ?? "",
          characterId: attackerId,
          triggerHook: "onCriticalHit",
          passiveSkillId: critSkill.skillId,
          effectDetail: "暴击获得连击势能！",
        },
        reason: "暴击触发势能返还",
        importance: "B",
      });
    }
  }

  // 防御者护甲磨损
  if (damage > 0) {
    const armorInstId = defender.equipment["armor"] ?? defender.equipment["body"] ?? defender.equipment["chest"];
    if (armorInstId) {
      const armor = state.itemInstances.get(armorInstId);
      if (armor && armor.durability !== undefined && armor.durability > 0) {
        durabilityEvents.push({
          type: "ITEM_DURABILITY_CHANGED",
          actorId: attackerId,
          targetIds: [defenderId],
          payload: {
            itemInstanceId: armorInstId,
            durabilityBefore: armor.durability,
            durabilityAfter: Math.max(0, armor.durability - 1),
            reason: "承受打击造成护甲磨损",
          },
          reason: "护甲磨损",
          importance: "C",
        });
      }
    }
  }

  return [...damageEvents, ...postureEvents, ...elementalEvents, ...passiveEvents, ...durabilityEvents];
}

export interface CombatEndResult {
  /** 判定出的结束状态（null = 战斗继续）；由调用方在提交成功后写回会话 */
  outcome: CombatState["status"] | null;
  events: ProposedEvent[];
}

/**
 * 战斗结束判定 + 结束事件；胜利分支追加战利品掉落（loot-engine）。
 *
 * **纯函数（P1-5）**：只读 state / combat，不改 `combat.status`——结束状态由回合管道在提交成功后
 * 写回会话（否则提交失败时会话会「已结束」而事件日志里没有 COMBAT_ENDED）。
 * 同一轮不动点内 deriveAll 用局部标记保证只判定一次，掉落不会重复产生。
 */
export function checkCombatEnd(state: GameState, combat: CombatState): CombatEndResult {
  const events: ProposedEvent[] = [];
  const party = combat.participants.filter((p) => p.side === "party");
  const enemies = combat.participants.filter((p) => p.side === "enemy");
  // 玩家倒下后没有可下达指令的控制者，立即进入败北结算，避免队友回合无限等待。
  const player = party.map((p) => state.characters.get(p.characterId)).find((c) => c?.kind === "player");
  const partyAlive = (!player || canFight(player)) && party.some((p) => canFight(state.characters.get(p.characterId)));
  const enemiesAlive = enemies.some((p) => canFight(state.characters.get(p.characterId)));
  let outcome: CombatState["status"] | null = null;
  if (!partyAlive) outcome = "lost";
  else if (!enemiesAlive) outcome = "won";
  if (!outcome) return { outcome: null, events };
  {
    events.push({
      type: "COMBAT_ENDED",
      payload: { combatId: combat.id, outcome, round: combat.round, survivors: combat.participants.filter((p) => state.characters.get(p.characterId)?.alive).map((p) => p.characterId) },
      reason: outcome === "won" ? "战斗胜利" : "战斗失败",
      importance: "A",
    });
    // 胜利掉落：胜者 = 我方存活成员（本引擎队伍即玩家），逐个被击败的敌方成员结算战利品
    if (outcome === "won" && combat.mode !== "sparring") {
      const victorId = party.find((p) => canFight(state.characters.get(p.characterId)))?.characterId;
      if (victorId) {
        for (const p of enemies) {
          if (!canFight(state.characters.get(p.characterId))) {
            events.push(...buildLootEvents(state, p.characterId, victorId, combat.id));
          }
        }
      }
    }
  }
  events.push(...buildCombatRecoveryEvents(state, combat));
  return { outcome, events };
}

/** 推进到下一个行动者（跳过死亡者） */
export function advanceTurn(state: GameState, combat: CombatState): void {
  for (let i = 0; i < combat.turnOrder.length; i++) {
    combat.currentIndex = (combat.currentIndex + 1) % combat.turnOrder.length;
    const id = combat.turnOrder[combat.currentIndex];
    if (canFight(state.characters.get(id))) {
      const participant = combat.participants.find((p) => p.characterId === id)!;
      participant.actionPoints = actionPointsPerTurn(state);
      participant.guarding = false;
      return;
    }
  }
}

export function currentActor(combat: CombatState): string {
  return combat.turnOrder[combat.currentIndex];
}

export function aliveParticipants(state: GameState, combat: CombatState): CharacterState[] {
  return combat.participants
    .map((p) => state.characters.get(p.characterId))
    .filter((character): character is CharacterState => canFight(character));
}
