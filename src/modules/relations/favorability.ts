/**
 * 好感度（favorability）：档位、奖励倍率与信任度策略。
 *
 * 与「信任」的分工（两者互不写入，避免语义混淆）：
 * - **信任** `dimensions.trust` —— 靠「做事」。完成任务大幅 +15，对话只 +1 且有天花板 `DIALOGUE_TRUST_CEILING`。
 * - **好感** `RelationshipState.favorability` —— 靠「相处」。由 AI 对话专用输出字段 `favorDelta` 驱动，
 *   决定奖励比例（任务奖励 / 交易价格 / 战利品）。
 *
 * 本模块是纯函数：UI 展示、奖励结算、交易定价、战利品、NPC 打招呼五处共用同一套档位定义。
 */

import type { CharacterState } from "@/types/character";

/** 好感度档位 */
export type FavorabilityTier = "cold" | "distant" | "neutral" | "warm" | "close";

export interface FavorabilityTierDef {
  key: FavorabilityTier;
  /** 中文标签（UI 徽章与叙事用） */
  label: string;
  /** 档位下界（含），上界为下一档的下界 - 1；最高档无上界 */
  min: number;
  /** 奖励倍率：>1 玩家得利，<1 减成 */
  rewardMultiplier: number;
  /** 打招呼风格说明（供 AI 指令与本地台词） */
  greetingStyle: string;
}

/** 好感度值域 */
export const FAVORABILITY_MIN = -100;
export const FAVORABILITY_MAX = 100;

/** 档位表：**按 min 降序**排列，`favorabilityTier` 用首个 min 命中项 */
export const FAVORABILITY_TIERS: readonly FavorabilityTierDef[] = [
  { key: "close", label: "交心", min: 70, rewardMultiplier: 1.35, greetingStyle: "热情主动，称呼熟稔，会关心你的近况" },
  { key: "warm", label: "熟络", min: 30, rewardMultiplier: 1.15, greetingStyle: "友好，愿意多聊两句" },
  { key: "neutral", label: "平常", min: -29, rewardMultiplier: 1.0, greetingStyle: "礼节性招呼" },
  { key: "distant", label: "疏远", min: -69, rewardMultiplier: 0.85, greetingStyle: "冷淡敷衍，不愿多说" },
  { key: "cold", label: "冷淡", min: -100, rewardMultiplier: 0.7, greetingStyle: "不理不睬，甚至冷语相向" },
] as const;

/** 对话带来的信任提升：小幅 */
export const TRUST_PER_DIALOGUE = 1;
/** 完成任务带来的信任提升：大幅 */
export const TRUST_PER_QUEST = 15;
/**
 * 对话能带到的信任天花板：`trust >= DIALOGUE_TRUST_CEILING` 时对话不再提升信任。
 * 语义即「对话只能小幅增加信任并且有上限」——再往上必须靠做事（完成任务）。
 */
export const DIALOGUE_TRUST_CEILING = 40;
/** 单条关系/好感度变化的幅度上限（proposal-verifier 强制，防 AI 一步刷满或打崩） */
export const MAX_RELATION_DELTA = 20;

/** 好感度读取的最小结构（避免与引擎 GameState 耦合） */
export interface FavorabilitySource {
  characters: Map<string, CharacterState>;
}

/**
 * 读取「NPC → 玩家」的好感度，即 **NPC 对玩家的好感**（决定他给你多少好处）。
 *
 * 方向说明：`RelationshipState` 是非对称的（`subjectId` 持有对 `targetId` 的看法），
 * 「NPC 好感度」应读 `npc.relationships[playerId].favorability`。
 * 旧存档缺字段视为 0。
 */
export function favorabilityOf(source: FavorabilitySource, npcId: string, playerId: string): number {
  return source.characters.get(npcId)?.relationships[playerId]?.favorability ?? 0;
}

/** 把好感度收敛到合法值域 */
export function clampFavorability(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(FAVORABILITY_MAX, Math.max(FAVORABILITY_MIN, Math.round(value)));
}

/** 取档位定义（区间：交心 ≥70 / 熟络 30~69 / 平常 -29~29 / 疏远 -69~-30 / 冷淡 ≤-70） */
export function favorabilityTier(value: number): FavorabilityTierDef {
  const v = clampFavorability(value);
  for (const tier of FAVORABILITY_TIERS) {
    if (v >= tier.min) return tier;
  }
  return FAVORABILITY_TIERS[FAVORABILITY_TIERS.length - 1];
}

/** 奖励倍率（任务奖励 / 战利品共用；交易方向见 economy/pricing） */
export function rewardMultiplierOf(value: number): number {
  return favorabilityTier(value).rewardMultiplier;
}
