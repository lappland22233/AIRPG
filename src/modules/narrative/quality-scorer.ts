/**
 * 叙事质量评分（启发式；分项可配置权重）。
 * 明确声明：这些指标是启发式评估，不是客观文学质量测量。
 */

import type { QualityScore } from "@/types";
import type { RepetitionReport } from "./repetition-detector";

export interface QualityWeights {
  relevance: number;
  consistency: number;
  novelty: number;
  newInfo: number;
  progression: number;
  characterVoice: number;
  repetitionPenalty: number;
  styleMatch: number;
}

export const DEFAULT_QUALITY_WEIGHTS: QualityWeights = {
  relevance: 0.15,
  consistency: 0.2,
  novelty: 0.15,
  newInfo: 0.1,
  progression: 0.15,
  characterVoice: 0.1,
  repetitionPenalty: 0.1,
  styleMatch: 0.05,
};

export interface ScoreInput {
  narration: string;
  /** 本轮行动参数（相关性） */
  action: { type: string; parameters: Record<string, unknown> };
  /** 与权威事实的冲突数量（一致性） */
  conflictCount: number;
  /** 重复检测报告（差异性/重复扣分） */
  repetition: RepetitionReport;
  /** 是否产生新信息（新事件/新记忆） */
  producedNewEvents: number;
  /** 是否推动目标或冲突（任务进度/战斗/关系变化） */
  progressedGoals: boolean;
  /** 出场角色数（人物独特性） */
  distinctSpeakers: number;
  /** 叙事长度是否符合配置 */
  lengthMatch: boolean;
  /** 对话占比是否符合配置 */
  dialogueRatio: number;
  configuredDialogueRatio: number;
}

/** 启发式分项评分（0-1） */
export function scoreNarrative(input: ScoreInput, weights: QualityWeights = DEFAULT_QUALITY_WEIGHTS): QualityScore {
  const { narration } = input;

  // 相关性：叙述是否提及行动对象/参数
  const paramText = Object.values(input.action.parameters).map((v) => String(v)).join("");
  const relevance = paramText.length > 0 && narration.includes(paramText.slice(0, 8)) ? 1 : narration.length > 20 ? 0.6 : 0.3;

  // 一致性：无冲突 = 1，每个冲突扣 0.5
  const consistency = Math.max(0, 1 - input.conflictCount * 0.5);

  // 差异性：1 - 重复度
  const novelty = 1 - input.repetition.overall;

  // 新信息：产生新事件数 → 归一
  const newInfo = Math.min(1, input.producedNewEvents / 3);

  // 推动目标/冲突
  const progression = input.progressedGoals ? 1 : 0.4;

  // 人物独特性：出场角色数（≥2 个有对话角色得分高）
  const characterVoice = Math.min(1, input.distinctSpeakers / 2);

  // 无意义重复扣分
  const repetitionPenalty = input.repetition.overall;

  // 文风遵循：长度与对话占比偏差
  const ratioDeviation = Math.abs(input.dialogueRatio - input.configuredDialogueRatio);
  const styleMatch = (input.lengthMatch ? 0.6 : 0.2) + (1 - Math.min(1, ratioDeviation * 2)) * 0.4;

  const scores: QualityScore = {
    overall: 0,
    relevance,
    consistency,
    novelty,
    newInfo,
    progression,
    characterVoice,
    repetitionPenalty,
    styleMatch,
  };
  scores.overall =
    weights.relevance * relevance +
    weights.consistency * consistency +
    weights.novelty * novelty +
    weights.newInfo * newInfo +
    weights.progression * progression +
    weights.characterVoice * characterVoice +
    weights.repetitionPenalty * (1 - repetitionPenalty) +
    weights.styleMatch * styleMatch;
  scores.overall = Math.round(Math.min(1, Math.max(0, scores.overall)) * 1000) / 1000;
  return scores;
}

/** 质量是否达标（低于阈值建议重试） */
export function isQualityAcceptable(score: QualityScore, threshold = 0.55): boolean {
  return score.overall >= threshold && score.consistency >= 0.5;
}
