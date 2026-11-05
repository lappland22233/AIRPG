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


/**
 * 纯函数：结算角色持有的持续状态（DoT / HoT，如中毒/流血/灼烧/再生）。
 * 保持纯函数性，派生标准 DAMAGE_APPLIED 或 CHARACTER_HEALED 权威事件。
 */
export function buildStatusPeriodicEvents(
  state: GameState,
  characterId: string,
  combatMode?: CombatMode,
): ProposedEvent[] {
  const character = state.characters.get(characterId);
  if (!character || !canFight(character) || !character.statusEffects?.length) return [];

  const events: ProposedEvent[] = [];
  let currentHp = character.hp;

  for (const effect of character.statusEffects) {
    if (currentHp <= 0 || !character.alive || character.actionState === "incapacitated" || character.actionState === "dead") {
      break;
    }

    const id = effect.effectId.toLowerCase();
    const isHot = id.includes("regen") || id.includes("再生") || id.includes("hot") || id.includes("复苏");
    const isDot = !isHot && (
      id.includes("poison") || id.includes("中毒") ||
      id.includes("burn") || id.includes("灼烧") || id.includes("燃烧") ||
      id.includes("bleed") || id.includes("流血") ||
      id.startsWith("dot:")
    );

    if (!isHot && !isDot) continue;

    const fallbackMagnitude = isHot
      ? 6
      : id.includes("burn") || id.includes("灼烧") || id.includes("燃烧")
        ? 6
        : id.includes("bleed") || id.includes("流血")
          ? 4
          : 5;
    const magnitude = effect.magnitude !== undefined && isFiniteNumber(effect.magnitude)
      ? Math.max(1, Math.floor(effect.magnitude))
      : fallbackMagnitude;

    if (isHot) {
      if (currentHp < character.maxHp) {
        const healAmount = Math.min(magnitude, character.maxHp - currentHp);
        if (healAmount > 0) {
          currentHp += healAmount;
          const reason = id.includes("regen") || id.includes("再生") ? "再生持续恢复" : "持续恢复";
          events.push({
            type: "CHARACTER_HEALED",
            actorId: undefined,
            targetIds: [characterId],
            payload: { targetId: characterId, amount: healAmount, reason },
            reason: `${character.name}受到${reason}（+${healAmount} HP）`,
            importance: "C",
          });
        }
      }
    } else {
      const damageType =
        id.includes("poison") || id.includes("中毒") ? "poison" :
        id.includes("burn") || id.includes("灼烧") || id.includes("燃烧") ? "fire" :
        id.includes("bleed") || id.includes("流血") ? "bleed" :
        id.startsWith("dot:") ? id.slice(4) || "dot" : "dot";
      const reasonLabel =
        damageType === "poison" ? "中毒持续伤害" :
        damageType === "fire" ? "灼烧持续伤害" :
        damageType === "bleed" ? "流血持续伤害" : "持续伤害";

      const dmgEvents = buildDamageEvents(
        state,
        undefined,
        characterId,
        magnitude,
        { damageType, reason: `${character.name}受到${reasonLabel}`, combatMode },
      );
      events.push(...dmgEvents);
      const applied = Math.min(currentHp, magnitude);
      currentHp -= applied;
    }
  }

  return events;
}
