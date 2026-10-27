/** 战斗伤害与击败事实。新事件固定结算方式，重放不读取后来修改的世界规则。 */
import type { CharacterState, ProposedEvent } from "@/types";
import type { CombatState } from "@/types/combat-session";
import type { GameState } from "./game-state";
import { createNpcCharacter } from "./character-factory";

export function canFight(character: CharacterState | undefined): boolean {
  return !!character && character.alive && character.hp > 0 && character.actionState !== "incapacitated" && character.actionState !== "dead";
}

export function buildDamageEvents(
  state: GameState,
  actorId: string | undefined,
  targetId: string,
  amount: number,
  options: { damageType: string; crit?: boolean; reason?: string },
): ProposedEvent[] {
  const target = state.characters.get(targetId);
  if (!target) throw new Error(`伤害目标不存在：${targetId}`);
  const damage = Math.max(0, Math.floor(amount));
  const defeatMode = state.world.ruleset.combat.deathEnabled === false ? "incapacitated" : "death";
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
export function normalizeDamageEvents(state: GameState, proposed: ProposedEvent[]): ProposedEvent[] {
  const shadow = { ...state, characters: new Map([...state.characters].map(([id, c]) => [id, { ...c }])) };
  const result: ProposedEvent[] = [];
  for (let index = 0; index < proposed.length; index += 1) {
    const event = proposed[index];
    if (event.type === "DAMAGE_APPLIED") {
      const targetId = String(event.payload.targetId ?? "");
      const target = shadow.characters.get(targetId);
      if (!target || !Number.isFinite(Number(event.payload.amount))) {
        result.push({ ...event, payload: { ...event.payload, defeatMode: state.world.ruleset.combat.deathEnabled === false ? "incapacitated" : "death" } });
        continue;
      }
      const normalized = buildDamageEvents(shadow, event.actorId, targetId, Number(event.payload.amount), {
        damageType: String(event.payload.damageType ?? "伤害"), crit: event.payload.crit === true, reason: event.reason,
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
      if (event.type === "CHARACTER_SPAWNED") {
        const character = event.payload.character as CharacterState | undefined;
        if (character?.id) shadow.characters.set(character.id, { ...character });
      } else if (event.type === "NPC_ADDED") {
        const id = String(event.payload.newNpcId ?? "");
        if (id && !shadow.characters.has(id)) {
          const rawLevel = Number(event.payload.level);
          const npc = createNpcCharacter(state.world, state.timelineId, {
            id, name: String(event.payload.name ?? ""), locationId: String(event.payload.locationId ?? ""),
            description: String(event.payload.description ?? ""),
            level: Number.isFinite(rawLevel) ? Math.min(state.world.ruleset.formulas.levelCap, Math.max(1, Math.floor(rawLevel))) : 1,
          });
          shadow.characters.set(id, npc);
        }
      }
      const targetId = String(event.payload.characterId ?? event.payload.targetId ?? "");
      const target = shadow.characters.get(targetId);
      if (!target) continue;
      if (event.type === "CHARACTER_DIED") {
        target.hp = 0; target.alive = false; target.actionState = "dead";
      } else if (event.type === "CHARACTER_INCAPACITATED" && target.alive) {
        target.hp = 0; target.actionState = "incapacitated";
      } else if (event.type === "CHARACTER_HEALED") {
        target.hp = Math.min(target.maxHp, target.hp + Math.max(0, Number(event.payload.amount)));
        if (target.alive && target.hp > 0 && target.actionState === "incapacitated") target.actionState = "idle";
      } else if (event.type === "CHARACTER_RECOVERED" && target.alive && target.actionState === "incapacitated") {
        target.hp = Math.min(target.maxHp, Math.max(1, Math.floor(Number(event.payload.hp ?? 1)))); target.actionState = "idle";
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
