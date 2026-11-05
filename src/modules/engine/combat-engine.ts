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
export function startCombat(state: GameState, partyIds: string[], enemyIds: string[], seed: number, mode?: CombatMode): {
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
    participants.push({ characterId: id, side: partyIds.includes(id) ? "party" : "enemy", hp: c.hp, actionPoints: ap });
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
  options: { damageMultiplier?: number; hitModifier?: number; combatMode?: CombatMode } = {},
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
  const hitRoll = random.next();
  rolls.push({ purpose: "hitChance", value: hitRoll, stateBefore: random.snapshot() });
  if (hitRoll * 100 > hitChance) {
    return buildDamageEvents(state, attackerId, defenderId, 0, { damageType: "miss", reason: "未命中", combatMode: options.combatMode });
  }

  const critRoll = random.next();
  rolls.push({ purpose: "critChance", value: critRoll, stateBefore: random.snapshot() });
  const crit = critRoll < ruleset.formulas.critChance;
  const baseDamage = formulaEvaluator.evaluate(ruleset.formulas.damage, {
    attack: attackerStats.attack,
    defense: defenderStats.defense,
    skillMultiplier: crit ? skillMultiplier * ruleset.formulas.critMultiplier : skillMultiplier,
  });
  const multiplier = options.damageMultiplier ?? 1;
  const damage = Math.max(1, Math.floor(baseDamage * multiplier));
  return buildDamageEvents(state, attackerId, defenderId, damage, {
    damageType: skill?.name ?? "普通攻击", crit, reason: crit ? `暴击命中（${damage}）` : `命中（${damage}）`, combatMode: options.combatMode,
  });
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
