/** 战斗伤害与击败事实。新事件固定结算方式，重放不读取后来修改的世界规则。 */
import type { CharacterState, GameEvent, ProposedEvent } from "@/types";
import type { CombatMode, CombatState } from "@/types/combat-session";
import { isFiniteNumber } from "@/utils/safe-num";
import type { GameState } from "./game-state";
import { applyEvent, cloneGameState } from "./game-state";

export function canFight(character: CharacterState | undefined): boolean {
  return !!character && character.alive && character.hp > 0 && character.actionState !== "incapacitated" && character.actionState !== "dead";
}

/** Resolve legacy sessions using the original world rule. */
export function combatDefeatMode(state: GameState, mode?: CombatMode): "death" | "incapacitated" {
  const activeMode = mode ?? (state.combatSession?.status === "active" ? state.combatSession.mode : undefined);
  if (activeMode === "sparring") return "incapacitated";
  if (activeMode === "lethal") return "death";
  return state.world.ruleset.combat.deathEnabled === false ? "incapacitated" : "death";
}

export function buildDamageEvents(
  state: GameState,
  actorId: string | undefined,
  targetId: string,
  amount: number,
  options: { damageType: string; crit?: boolean; reason?: string; combatMode?: CombatMode },
): ProposedEvent[] {
  const target = state.characters.get(targetId);
  if (!target) throw new Error(`伤害目标不存在：${targetId}`);
  // P0 NaN 防御：非有限数的 amount 视为 0（拒绝产生 NaN 伤害事件）
  const damage = isFiniteNumber(amount) ? Math.max(0, Math.floor(amount)) : 0;
  const defeatMode = combatDefeatMode(state, options.combatMode);
  const reason = options.reason ?? options.damageType;
  const events: ProposedEvent[] = [{
    type: "DAMAGE_APPLIED", actorId, targetIds: [targetId],
    payload: { targetId, amount: damage, damageType: options.damageType, crit: options.crit ?? false, hpAfter: Math.max(0, target.hp - damage), defeatMode },
    reason, importance: "B",
  }];
  if (canFight(target) && damage >= target.hp) {
    events.push({
      type: defeatMode === "death" ? "CHARACTER_DIED" : "CHARACTER_INCAPACITATED",
      actorId, targetIds: [targetId],
      payload: { characterId: targetId, cause: options.damageType, ...(target.locationId ? { locationId: target.locationId } : {}) },
      reason: `${target.name}${defeatMode === "death" ? "死亡" : "被击倒"}`,
      importance: defeatMode === "death" ? "S" : "A",
    });
  }
  return events;
}

/** 仅用于新提交；为 AI/插件及旧攻击入口补齐权威伤害模式与击败事实。 */
export function normalizeDamageEvents(state: GameState, proposed: ProposedEvent[], combatMode?: CombatMode): ProposedEvent[] {
  if (!proposed.some((event) => event.type === "DAMAGE_APPLIED")) return proposed;
  let shadow = cloneGameState(state);
  const result: ProposedEvent[] = [];
  // These core reducers can change HP, derived maximum HP, or the characters and
  // equipment used to calculate them. Run them in order, without touching the
  // authoritative draft or invoking plugin reducers during this preview.
  const shadowTypes = new Set([
    "CHARACTER_SPAWNED", "NPC_ADDED", "ITEM_ADDED", "ITEM_ACQUIRED", "ITEM_REMOVED", "ITEM_CONSUMED",
    "ITEM_EQUIPPED", "ITEM_UNEQUIPPED", "LEVEL_UP", "STATUS_EFFECT_ADDED", "STATUS_EFFECT_REMOVED",
    "CHARACTER_ACTION_COMPLETED", "CHARACTER_HEALED", "CHARACTER_DIED", "CHARACTER_INCAPACITATED",
    "CHARACTER_RECOVERED", "CHARACTER_REVIVED",
  ]);
  for (let index = 0; index < proposed.length; index += 1) {
    const event = proposed[index];
    if (event.type === "DAMAGE_APPLIED") {
      const targetId = String(event.payload.targetId ?? "");
      const target = shadow.characters.get(targetId);
      if (!target || !Number.isFinite(Number(event.payload.amount))) {
        result.push({ ...event, payload: { ...event.payload, defeatMode: combatDefeatMode(shadow, combatMode) } });
        continue;
      }
      const normalized = buildDamageEvents(shadow, event.actorId, targetId, Number(event.payload.amount), {
        damageType: String(event.payload.damageType ?? "伤害"), crit: event.payload.crit === true, reason: event.reason, combatMode,
      });
      result.push({ ...event, payload: { ...event.payload, ...normalized[0].payload } });
      target.hp = Number(normalized[0].payload.hpAfter);
      if (normalized.length > 1) {
        const fact = normalized[1];
        const alreadyRecorded = proposed.slice(index + 1).some((next) => next.type === fact.type && next.payload.characterId === targetId);
        if (!alreadyRecorded) result.push(fact);
        target.alive = fact.type !== "CHARACTER_DIED";
        target.actionState = target.alive ? "incapacitated" : "dead";
      }
    } else {
      result.push(event);
      if (!shadowTypes.has(event.type)) continue;
      // A failed proposal must not affect normalization of subsequent proposals.
      const candidate = cloneGameState(shadow);
      const preview: GameEvent = { ...event, id: `damage-preview-${index}`, timelineId: state.timelineId,
        turnId: "damage-preview", seq: 0, targetIds: event.targetIds ?? [], occurredAt: candidate.worldTime,
        sourceActionId: "damage-preview", rulesetVersion: candidate.rulesetVersion };
      try {
        applyEvent(candidate, preview);
        shadow = candidate;
      } catch {
        // The normal transaction path will reject or drop this proposal.
      }
    }
  }
  return result;
}

export function buildCombatRecoveryEvents(state: GameState, combat: CombatState): ProposedEvent[] {
  return combat.participants.flatMap(({ characterId }) => {
    const character = state.characters.get(characterId);
    return character?.alive && character.actionState === "incapacitated" ? [{
      type: "CHARACTER_RECOVERED", targetIds: [characterId], payload: { characterId, hp: 1 },
      reason: "战斗结束，恢复行动能力", importance: "B" as const,
    }] : [];
  });
}
