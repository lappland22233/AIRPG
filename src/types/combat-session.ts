/**
 * 战斗会话类型（供 types/plugin.ts 引用，避免循环依赖）。
 */

export interface CombatantState {
  characterId: string;
  side: "party" | "enemy";
  hp: number;
  actionPoints: number;
}

export interface CombatState {
  id: string;
  worldId: string;
  timelineId: string;
  participants: CombatantState[];
  turnOrder: string[];
  currentIndex: number;
  round: number;
  status: "active" | "won" | "lost" | "fled" | "ended";
  seed: number;
  startedAt: number;
}
