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

export type CombatSide = "party" | "enemy";

export interface CombatantState {
  characterId: string;
  side: CombatSide;
  hp: number;
  actionPoints: number;
}

export interface CombatState {
  id: string;
  worldId: string;
  timelineId: string;
  participants: CombatantState[];
  /** 行动顺序（角色 ID，速度降序） */
  turnOrder: string[];
  currentIndex: number;
  round: number;
  status: "active" | "won" | "lost" | "fled" | "ended";
  seed: number;
  startedAt: number;
}

export interface CombatRollRecord {
  purpose: string;
  value: number;
  stateBefore: number;
}

/** 开始战斗：按速度决定行动顺序 */
export function startCombat(state: GameState, partyIds: string[], enemyIds: string[], seed: number): {
  combat: CombatState;
  events: ProposedEvent[];
} {
  const participants: CombatantState[] = [];
  for (const id of [...partyIds, ...enemyIds]) {
    const c = state.characters.get(id);
    if (!c) throw new EngineRuleError(`战斗参与者不存在：${id}`);
    if (!c.alive) throw new EngineRuleError(`${c.name} 已死亡，无法参战`);
    participants.push({ characterId: id, side: partyIds.includes(id) ? "party" : "enemy", hp: c.hp, actionPoints: 1 });
  }
  const speedOf = (id: string): number => state.characters.get(id)?.finalAttributes.agility ?? 0;
  const turnOrder = participants.map((p) => p.characterId).sort((a, b) => speedOf(b) - speedOf(a));
  const combat: CombatState = {
    id: uuid(),
    worldId: state.worldId,
    timelineId: state.timelineId,
    participants,
    turnOrder,
    currentIndex: 0,
    round: 1,
    status: "active",
    seed,
    startedAt: state.worldTime,
  };
  const events: ProposedEvent[] = [
    {
      type: "COMBAT_STARTED",
      payload: { combatId: combat.id, participants: participants.map((p) => p.characterId), round: 1 },
      reason: "战斗开始",
      importance: "A",
    },
  ];
  return { combat, events };
}

/** 攻击结算：命中 → 暴击 → 伤害（公式见世界规则集） */
export function resolveAttack(
  state: GameState,
  attackerId: string,
  defenderId: string,
  skill: SkillDefinition | undefined,
  random: RandomSource,
  rolls: CombatRollRecord[],
): ProposedEvent[] {
  const attacker = state.characters.get(attackerId);
  const defender = state.characters.get(defenderId);
  if (!attacker || !defender) throw new EngineRuleError("攻击者或防御者不存在");
  if (!attacker.alive) throw new EngineRuleError(`${attacker.name} 已死亡，无法攻击`);
  if (!defender.alive) throw new EngineRuleError(`${defender.name} 已死亡`);

  const ruleset = state.world.ruleset;
  const attackerStats = computeDerivedStats(attacker.finalAttributes, ruleset, { attack: 0, defense: 0 });
  const defenderStats = computeDerivedStats(defender.finalAttributes, ruleset, { attack: 0, defense: 0 });
  const skillMultiplier = skill?.damageMultiplier ? formulaEvaluator.evaluate(skill.damageMultiplier, { level: 1 }) : 1;

  const hitChance = Math.min(
    98,
    Math.max(20, formulaEvaluator.evaluate(ruleset.formulas.hitChance, {
      attackerAgility: attacker.finalAttributes.agility,
      defenderAgility: defender.finalAttributes.agility,
    })),
  );
  const hitRoll = random.next();
  rolls.push({ purpose: "hitChance", value: hitRoll, stateBefore: random.snapshot() });
  if (hitRoll * 100 > hitChance) {
    return [
      {
        type: "DAMAGE_APPLIED",
        actorId: attackerId,
        targetIds: [defenderId],
        payload: { targetId: defenderId, amount: 0, damageType: "miss", crit: false, hpAfter: defender.hp },
        reason: "未命中",
        importance: "B",
      },
    ];
  }

  const critRoll = random.next();
  rolls.push({ purpose: "critChance", value: critRoll, stateBefore: random.snapshot() });
  const crit = critRoll < ruleset.formulas.critChance;
  const baseDamage = formulaEvaluator.evaluate(ruleset.formulas.damage, {
    attack: attackerStats.attack,
    defense: defenderStats.defense,
    skillMultiplier: crit ? skillMultiplier * ruleset.formulas.critMultiplier : skillMultiplier,
  });
  const damage = Math.max(1, Math.floor(baseDamage));
  return [
    {
      type: "DAMAGE_APPLIED",
      actorId: attackerId,
      targetIds: [defenderId],
      payload: { targetId: defenderId, amount: damage, damageType: skill?.name ?? "普通攻击", crit, hpAfter: Math.max(0, defender.hp - damage) },
      reason: crit ? `暴击命中（${damage}）` : `命中（${damage}）`,
      importance: "B",
    },
  ];
}

/**
 * 战斗结束判定 + 结束事件；胜利分支追加战利品掉落（loot-engine）。
 * 掉落事件与 COMBAT_ENDED 同批派生落地；deriveAll 只在 combat.status === "active" 时
 * 调用本函数，而本函数一旦判定结束就置 status，因此掉落天然不会重复产生。
 */
export function checkCombatEnd(state: GameState, combat: CombatState): ProposedEvent[] {
  const events: ProposedEvent[] = [];
  const party = combat.participants.filter((p) => p.side === "party");
  const enemies = combat.participants.filter((p) => p.side === "enemy");
  const partyAlive = party.some((p) => state.characters.get(p.characterId)?.alive);
  const enemiesAlive = enemies.some((p) => state.characters.get(p.characterId)?.alive);
  let outcome: CombatState["status"] | null = null;
  if (!partyAlive) outcome = "lost";
  else if (!enemiesAlive) outcome = "won";
  if (outcome) {
    combat.status = outcome;
    events.push({
      type: "COMBAT_ENDED",
      payload: { combatId: combat.id, outcome, round: combat.round, survivors: combat.participants.filter((p) => state.characters.get(p.characterId)?.alive).map((p) => p.characterId) },
      reason: outcome === "won" ? "战斗胜利" : "战斗失败",
      importance: "A",
    });
    // 胜利掉落：胜者 = 我方存活成员（本引擎队伍即玩家），逐个被击败的敌方成员结算战利品
    if (outcome === "won") {
      const victorId = party.find((p) => state.characters.get(p.characterId)?.alive)?.characterId;
      if (victorId) {
        for (const p of enemies) {
          if (!state.characters.get(p.characterId)?.alive) {
            events.push(...buildLootEvents(state, p.characterId, victorId));
          }
        }
      }
    }
  }
  return events;
}

/** 推进到下一个行动者（跳过死亡者） */
export function advanceTurn(state: GameState, combat: CombatState): void {
  for (let i = 0; i < combat.turnOrder.length; i++) {
    combat.currentIndex = (combat.currentIndex + 1) % combat.turnOrder.length;
    const id = combat.turnOrder[combat.currentIndex];
    if (state.characters.get(id)?.alive) return;
  }
}

export function currentActor(combat: CombatState): string {
  return combat.turnOrder[combat.currentIndex];
}

export function aliveParticipants(state: GameState, combat: CombatState): CharacterState[] {
  return combat.participants
    .map((p) => state.characters.get(p.characterId))
    .filter((c): c is CharacterState => Boolean(c?.alive));
}
