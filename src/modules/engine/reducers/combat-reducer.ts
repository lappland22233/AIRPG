import { deepClone } from "@/db/clone";
import type { GameEvent } from "@/types";
import type { CombatState } from "@/types/combat-session";
import type { GameState } from "../game-state";

export function applyCombatEvent(state: GameState, event: GameEvent): boolean {
  const p = event.payload;
  switch (event.type) {
    case "COMBAT_STARTED":
    case "COMBAT_ACTION_TAKEN":
      // 战斗生命周期与行动记录（战斗会话状态由 runtime 维护，权威事实以事件为准）
      return true;
    case "COMBAT_POSTURE_CHANGED": {
      if (state.combatSession && state.combatSession.id === p.combatId) {
        const participant = state.combatSession.participants.find((item) => item.characterId === String(p.targetId));
        if (participant) {
          participant.postureCurrent = Number(p.postureAfter);
          participant.isStaggered = Boolean(p.isStaggered);
        }
      }
      return true;
    }
    case "COMBAT_SESSION_UPDATED": {
      const session = p.session as CombatState | undefined;
      if (session) {
        state.combatSession = { ...deepClone(session), worldId: state.worldId, timelineId: state.timelineId };
      }
      state.combatRandomState = Number(p.randomState);
      return true;
    }
    case "COMBAT_ENDED": {
      if (state.combatSession && state.combatSession.id === p.combatId) {
        state.combatSession.status = p.outcome as CombatState["status"];
      }
      return true;
    }
    case "ELEMENTAL_REACTION_OCCURRED": {
      if (state.combatSession && state.combatSession.id === p.combatId) {
        const participant = state.combatSession.participants.find((item) => item.characterId === String(p.targetId));
        if (participant) {
          const rx = String(p.reactionType);
          if (rx === "shatter") {
            participant.postureCurrent = Math.floor((participant.postureCurrent ?? 50) * 0.5);
            participant.elements = (participant.elements ?? []).filter((e) => e !== "ice");
          } else if (rx === "deep_freeze") {
            participant.isStaggered = true;
            participant.elements = ["ice"];
          } else if (rx === "blaze_explosion") {
            participant.elements = ["fire"];
          } else if (rx === "electrocute") {
            participant.elements = (participant.elements ?? []).filter((e) => e !== "water");
          }
        }
      }
      return true;
    }
    case "REACTIVE_PASSIVE_TRIGGERED":
      return true;
    default:
      return false;
  }
}

