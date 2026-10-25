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
  /** 本回合是否处于防御姿态（受到的伤害减半，直到自己下次行动前） */
  guarding?: boolean;
}

/** 防御姿态的伤害倍率（回合制常见设定：防御后本回合受到的伤害减半） */
export const GUARD_DAMAGE_MULTIPLIER = 0.5;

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
  options: { damageMultiplier?: number } = {},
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
  const multiplier = options.damageMultiplier ?? 1;
  const damage = Math.max(1, Math.floor(baseDamage * multiplier));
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
  const partyAlive = (player?.alive ?? true) && party.some((p) => state.characters.get(p.characterId)?.alive);
  const enemiesAlive = enemies.some((p) => state.characters.get(p.characterId)?.alive);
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
  return { outcome, events };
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
