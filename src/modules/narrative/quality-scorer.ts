/**
 * 叙事质量评分（启发式；分项可配置权重）。
 * 明确声明：这些指标是启发式评估，不是客观文学质量测量。
 *
 * 2026-10-20 修正两处计量错误：
 * - `lengthMatch` 改为按世界的目标字数（150/300/500）判定，不再硬编码 50 字；
 * - `styleMatch` 不再拿「对白条数」与 0~1 的 `dialogueRatio` 相减（单位不一致），
 *   改为「长度符合 + 句长变化」；对白占比只在对白通道存在时才参与。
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
  /** 旁白目标字数（来自世界叙事配置；缺省 300，兼容旧调用） */
  targetLength?: number;
  /** 是否存在独立的对白通道（单次模式 = true；旁白通道单独评分 = false） */
  hasDialogueChannel?: boolean;
  /** 对白条数（仅 hasDialogueChannel 时参与风格评分） */
  dialogueLineCount?: number;
  /** 世界配置的对话占比（0~1） */
  configuredDialogueRatio?: number;
}

/** 句长变化（0~1）：太整齐的排比句是典型的 AI 腔 */
function sentenceLengthVariety(text: string): number {
  const sentences = text
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim().length)
    .filter((n) => n > 0);
  if (sentences.length < 3) return 0.4;
  const mean = sentences.reduce((sum, n) => sum + n, 0) / sentences.length;
  if (mean <= 0) return 0;
  const variance = sentences.reduce((sum, n) => sum + (n - mean) ** 2, 0) / sentences.length;
  const stddev = Math.sqrt(variance);
  // 变异系数 ≥ 0.5 视为有明显长短变化
  return Math.min(1, (stddev / mean) / 0.5);
}

/** 启发式分项评分（0-1） */
export function scoreNarrative(input: ScoreInput, weights: QualityWeights = DEFAULT_QUALITY_WEIGHTS): QualityScore {
  const { narration } = input;

  // 相关性：叙述是否提及行动对象/参数；无参数的行动（wait/rest）给中性分
  const paramText = Object.values(input.action.parameters).map((v) => String(v)).join("");
  const relevance =
    paramText.length > 0
      ? narration.includes(paramText.slice(0, 8))
        ? 1
        : narration.length > 20
          ? 0.6
          : 0.3
      : narration.length > 20
        ? 0.6
        : 0.4;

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

  // 文风遵循：长度 + 句长变化（对白占比只在存在对白通道时参与）
  const target = Math.max(1, input.targetLength ?? 300);
  const lengthMatch = narration.length >= target * 0.45 && narration.length <= target * 1.6;
  const variety = sentenceLengthVariety(narration);
  let styleMatch = (lengthMatch ? 0.6 : 0.25) + variety * 0.4;
  if (input.hasDialogueChannel && input.configuredDialogueRatio !== undefined) {
    const paragraphs = Math.max(1, narration.split(/\n+/).filter((p) => p.trim()).length);
    const total = paragraphs + (input.dialogueLineCount ?? 0);
    const actualRatio = total > 0 ? (input.dialogueLineCount ?? 0) / total : 0;
    const deviation = Math.abs(actualRatio - input.configuredDialogueRatio);
    styleMatch = styleMatch * 0.6 + (1 - Math.min(1, deviation * 2)) * 0.4;
  }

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
