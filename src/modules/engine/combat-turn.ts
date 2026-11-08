/** 纯战斗指令计划器：试算一个玩家指令及随后自动行动，成功提交后才应用 nextCombat。 */
import type { ProposedEvent, RandomSource, SkillDefinition } from "@/types";
import type { CombatState } from "@/types/combat-session";
import type { GameState } from "./game-state";
import { applyEvents, cloneGameState } from "./game-state";
import { uuid } from "@/db/uuid";
import { actionPointsPerTurn, checkCombatEnd, GUARD_DAMAGE_MULTIPLIER, resolveAttack, type CombatRollRecord } from "./combat-engine";
import { buildUseItemEvents } from "./inventory-engine";
import { buildCombatRecoveryEvents, buildStatusPeriodicEvents, canFight } from "./combat-events";
import { characterActionCompletedEvent } from "./skill-events";
import { buildSkillEvents } from "./skill-engine";
import { planCombatAiAction } from "./combat-ai";

export type CombatActionKind = "attack" | "precise_attack" | "power_attack" | "wait" | "skill" | "defend" | "item" | "flee" | "surrender";

export interface CombatActionInput {
  actorId: string;
  kind: CombatActionKind;
  targetId?: string;
  skillId?: string;
  itemId?: string;
  element?: "fire" | "water" | "lightning" | "oil" | "ice" | "physical";
}

export interface CombatTurnPlan {
  events: ProposedEvent[];
  outcome: CombatState["status"] | null;
  turnIndex: number;
  round: number;
  guarding: Record<string, boolean>;
  nextCombat: CombatState;
}

const ACTION_LABEL: Record<CombatActionKind, string> = {
  attack: "攻击", precise_attack: "精确攻击", power_attack: "强力攻击", wait: "结束回合", skill: "使用技能", defend: "防御", item: "使用物品", flee: "撤退", surrender: "投降",
};

function actionEvent(combat: CombatState, actorId: string, kind: CombatActionKind, targetId?: string): ProposedEvent {
  return {
    type: "COMBAT_ACTION_TAKEN", actorId, targetIds: targetId ? [targetId] : [],
    payload: { combatId: combat.id, round: combat.round, actorId, action: kind, detail: ACTION_LABEL[kind], ...(targetId ? { targetId } : {}) },
    reason: `${ACTION_LABEL[kind]}（第 ${combat.round} 回合）`, importance: "C",
  };
}

function pickTarget(state: GameState, combat: CombatState, actorId: string): string | undefined {
  const self = combat.participants.find((p) => p.characterId === actorId);
  const enemies = combat.participants.filter((p) => p.side !== self?.side && canFight(state.characters.get(p.characterId)));
  const frontlineEnemies = enemies.filter((p) => (p.position ?? "front") === "front");
  const candidates = frontlineEnemies.length > 0 ? frontlineEnemies : enemies;
  return candidates
    .sort((a, b) => {
      const ca = state.characters.get(a.characterId)!;
      const cb = state.characters.get(b.characterId)!;
      return ca.hp / Math.max(1, ca.maxHp) - cb.hp / Math.max(1, cb.maxHp);
    })[0]?.characterId;
}

export function planCombatTurn(
  state: GameState,
  combat: CombatState,
  input: CombatActionInput,
  random: RandomSource,
  rolls: CombatRollRecord[],
  _skillOf: (skillId: string | undefined) => SkillDefinition | undefined,
  stopAtActorId = input.actorId,
): CombatTurnPlan {
  if (!Object.hasOwn(ACTION_LABEL, input.kind)) throw new Error("未知战斗指令");
  const draft = cloneGameState(state);
  const next = structuredClone(combat);
  // Opening automatic turns also need the chosen mode before the first checkpoint.
  draft.combatSession = next;
  const ap = actionPointsPerTurn(state);
  next.commandSequence = (next.commandSequence ?? 0) + 1;
  for (const participant of next.participants) {
    if (!Number.isInteger(participant.actionPoints) || participant.actionPoints < 0) participant.actionPoints = ap;
  }
  if (next.status !== "active") throw new Error("当前没有进行中的战斗");
  if (next.turnOrder[next.currentIndex] !== input.actorId) throw new Error("还没轮到该角色行动");
  const first = next.participants.find((p) => p.characterId === input.actorId);
  if (!first || first.actionPoints <= 0 || !canFight(draft.characters.get(input.actorId))) throw new Error("当前角色无法行动");
  const events: ProposedEvent[] = [];
  let outcome: CombatState["status"] | null = null;
  const record = (proposed: ProposedEvent[]): void => {
    events.push(...proposed);
    applyEvents(draft, proposed.map((event) => ({
      ...event, id: uuid(), timelineId: state.timelineId, turnId: `combat-r${next.round}`, seq: 0,
      targetIds: event.targetIds ?? [], occurredAt: draft.worldTime, sourceActionId: "combat-internal", rulesetVersion: state.rulesetVersion,
    })));
  };
  const finish = (): void => {
    const end = checkCombatEnd(draft, next);
    if (end.outcome) { outcome = end.outcome; next.status = outcome; record(end.events); }
  };
  const exit = (actorId: string, kind: "flee" | "surrender"): void => {
    const rules = state.world.ruleset.combat;
    if (kind === "flee" && !rules.allowRetreat) throw new Error("当前世界规则不允许撤退");
    if (kind === "surrender" && !rules.allowSurrender) throw new Error("当前世界规则不允许投降");
    outcome = kind === "flee" ? "fled" : "surrendered";
    next.status = outcome;
    record([actionEvent(next, actorId, kind), characterActionCompletedEvent(actorId), {
      type: "COMBAT_ENDED", payload: { combatId: next.id, outcome, round: next.round, survivors: next.participants.filter((p) => draft.characters.get(p.characterId)?.alive).map((p) => p.characterId) },
      reason: kind === "flee" ? "撤退脱离战斗" : "投降结束战斗", importance: "A",
    }, ...buildCombatRecoveryEvents(draft, next)]);
  };
  const act = (action: CombatActionInput): void => {
    const actor = next.participants.find((p) => p.characterId === action.actorId)!;
    if (action.kind === "flee" || action.kind === "surrender") { exit(action.actorId, action.kind); return; }
    if (action.kind === "defend" || action.kind === "wait") {
      if (action.kind === "defend") actor.guarding = true;
      actor.actionPoints = 0;
      record([actionEvent(next, action.actorId, action.kind), characterActionCompletedEvent(action.actorId)]);
      finish();
      return;
    }
    let effects: ProposedEvent[];
    if (action.kind === "item") {
      if (!action.itemId) throw new Error("使用物品需要指定 itemId");
      effects = buildUseItemEvents(draft, action.actorId, action.itemId, 1);
    } else if (action.kind === "skill") {
      if (!action.skillId) throw new Error("使用技能需要指定 skillId");
      effects = buildSkillEvents(draft, action.actorId, action.skillId, action.targetId, random, rolls, next);
    } else {
      if (action.skillId) throw new Error("请通过技能指令使用技能");
      const targetId = action.targetId ?? pickTarget(draft, next, action.actorId);
      const target = next.participants.find((p) => p.characterId === targetId);
      if (!target || target.side === actor.side) throw new Error("只能攻击本场战斗中的敌方目标");
      if (!canFight(draft.characters.get(target.characterId))) throw new Error("目标已倒下，请选择其它目标");
      if (target.position === "back") {
        const hasLivingFrontline = next.participants.some(
          (p) => p.side === target.side && (p.position ?? "front") === "front" && canFight(draft.characters.get(p.characterId)),
        );
        if (hasLivingFrontline) {
          throw new Error("无法攻击后排目标：受到敌方前排掩护阻挡");
        }
      }
      action = { ...action, targetId };
      const tactic = action.kind === "precise_attack" ? { hitModifier: 15, damageMultiplier: 0.75 }
        : action.kind === "power_attack" ? { hitModifier: -15, damageMultiplier: 1.5 }
        : { hitModifier: 0, damageMultiplier: 1 };
      effects = resolveAttack(draft, action.actorId, target.characterId, undefined, random, rolls, {
        hitModifier: tactic.hitModifier,
        damageMultiplier: tactic.damageMultiplier * (target.guarding ? GUARD_DAMAGE_MULTIPLIER : 1),
        combatMode: next.mode,
        element: action.element,
      });
    }
    record([actionEvent(next, action.actorId, action.kind, action.targetId), ...effects, characterActionCompletedEvent(action.actorId)]);
    actor.actionPoints -= 1;
    finish();
  };
  const advance = (): boolean => {
    for (let count = 0; count < next.turnOrder.length; count += 1) {
      next.currentIndex = (next.currentIndex + 1) % next.turnOrder.length;
      if (next.currentIndex === 0) next.round += 1;
      const id = next.turnOrder[next.currentIndex];
      if (canFight(draft.characters.get(id))) {
        const participant = next.participants.find((p) => p.characterId === id)!;
        participant.actionPoints = ap;
        participant.guarding = false;
        let wasStaggered = false;
        if (participant.isStaggered) {
          wasStaggered = true;
          participant.actionPoints = 0;
          participant.isStaggered = false;
          participant.postureCurrent = Math.floor((participant.postureMax ?? 50) * 0.5);
          record([
            actionEvent(next, id, "wait"),
            {
              type: "COMBAT_POSTURE_CHANGED",
              actorId: id,
              targetIds: [id],
              payload: {
                combatId: next.id,
                targetId: id,
                postureBefore: 0,
                postureAfter: participant.postureCurrent,
                isStaggered: false,
              },
              reason: `${draft.characters.get(id)?.name ?? id} 处于失衡状态，跳过本次行动`,
              importance: "B",
            },
            characterActionCompletedEvent(id),
          ]);
        }
        const periodicEvents = buildStatusPeriodicEvents(draft, id, next.mode);
        if (periodicEvents.length > 0) {
          record(periodicEvents);
          finish();
        }
        if (!wasStaggered && participant.actionPoints > 0 && canFight(draft.characters.get(id))) {
          return true;
        }
      }
    }
    return false;
  };

  const initialActorId = next.turnOrder[next.currentIndex];
  if (next.round === 1 && input.actorId === initialActorId) {
    const participant = next.participants.find((p) => p.characterId === initialActorId);
    if (participant && participant.actionPoints === ap) {
      const periodicEvents = buildStatusPeriodicEvents(draft, initialActorId, next.mode);
      if (periodicEvents.length > 0) {
        record(periodicEvents);
        finish();
      }
    }
  }

  if (canFight(draft.characters.get(input.actorId)) && !outcome) {
    act(input);
  }
  // 自动角色在到达玩家前依次耗完自己的 AP。
  let remaining = next.turnOrder.length * (ap + 1) + 1;
  while (!outcome) {
    if (--remaining < 0) throw new Error("自动战斗行动超过可结算上限");
    let actorId = next.turnOrder[next.currentIndex];
    const participant = next.participants.find((p) => p.characterId === actorId)!;
    if (participant.actionPoints <= 0 || !canFight(draft.characters.get(actorId))) {
      if (!advance()) { finish(); break; }
      actorId = next.turnOrder[next.currentIndex];
    }
    if (actorId === stopAtActorId) break;
    const aiAction = planCombatAiAction(draft, next, actorId, random);
    try {
      act(aiAction);
    } catch {
      act({ actorId, kind: "attack", targetId: pickTarget(draft, next, actorId) });
    }
  }
  for (const participant of next.participants) participant.hp = draft.characters.get(participant.characterId)?.hp ?? participant.hp;
  return {
    events, outcome, turnIndex: next.currentIndex, round: next.round,
    guarding: Object.fromEntries(next.participants.map((p) => [p.characterId, p.guarding === true])), nextCombat: next,
  };
}
