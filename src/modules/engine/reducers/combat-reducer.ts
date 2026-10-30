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
    default:
      return false;
  }
}

