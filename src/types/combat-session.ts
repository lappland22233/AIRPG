/**
 * 战斗会话类型（供 types/plugin.ts 引用，避免循环依赖）。
 */

/** A bout chooses its own stakes, independent of the world's default. */
export type CombatMode = "lethal" | "sparring";

export interface CombatantState {
  characterId: string;
  side: "party" | "enemy";
  hp: number;
  actionPoints: number;
  /** 防御持续到该角色下一次回合开始。 */
  guarding?: boolean;
  /** 战术站位：前排近战阻挡，后排远程/辅助（缺省默认为 front） */
  position?: "front" | "back";
  /** 当前架势值 */
  postureCurrent?: number;
  /** 最大架势值 */
  postureMax?: number;
  /** 是否处于失衡瘫痪状态（跳过回合，受暴击率 100%，承伤 1.5 倍） */
  isStaggered?: boolean;
  /** 失衡持续回合数 */
  staggerTurnsRemaining?: number;
  /** 携带的元素附着标签（fire, water, lightning, oil, ice） */
  elements?: ("fire" | "water" | "lightning" | "oil" | "ice")[];
}

export interface CombatState {
  id: string;
  worldId: string;
  timelineId: string;
  participants: CombatantState[];
  turnOrder: string[];
  currentIndex: number;
  round: number;
  status: "active" | "won" | "lost" | "fled" | "surrendered" | "ended";
  /** Old sessions omit this and retain the world's original death rule. */
  mode?: CombatMode;
  /** 已接受的指令序号，供多行动点回合的幂等与恢复使用。旧会话缺省为 0。 */
  commandSequence: number;
  seed: number;
  startedAt: number;
}
