/**
 * 质量重试管理：与网络重试分离。
 * - 网络重试：重发同一请求（request-manager 负责）。
 * - 质量重试：只重跑未提交的叙事草稿；已提交的事实不得因重写改变。
 * 默认最多两次质量重试；仍不合格则降级（缩短叙述/仅呈现已验证结果）。
 *
 * 2026-10-20 修复：
 * - 反馈由调用方注入（按最低分项 + 复核问题生成）；**没有可执行反馈时立即停止**，
 *   不再用完全相同的 messages 重发；
 * - `facts_only` 降级只清空旁白，不再吞掉已经生成的对白。
 */

import type { AIStoryResponse, QualityScore } from "@/types";
import { buildRepetitionFeedback, type RepetitionReport } from "./repetition-detector";
import { isQualityAcceptable } from "./quality-scorer";

export interface QualityRetryPolicy {
  maxRetries: number; // 默认 2
  acceptThreshold: number; // 默认 0.55
}

export const DEFAULT_RETRY_POLICY: QualityRetryPolicy = { maxRetries: 2, acceptThreshold: 0.55 };

export interface RetryAttempt<T> {
  attempt: number;
  result: T;
  quality: QualityScore;
  repetition: RepetitionReport;
  accepted: boolean;
}

export interface DegradeDecision {
  degraded: boolean;
  strategy: "none" | "shorten" | "facts_only";
  message: string;
}

export interface QualityOutcome {
  response: AIStoryResponse;
  quality: QualityScore;
  repetition: RepetitionReport;
}

export interface QualityRetryOptions<T extends QualityOutcome> {
  /** 生成下一次重试的反馈；返回空串表示「没有可执行的改写方向」 */
  feedback?: (outcome: T) => string;
  /** 自定义接受条件（如旁白复核有硬问题时即使分数高也不接受） */
  accept?: (outcome: T) => boolean;
}

/**
 * 质量重试编排器。
 * generate 回调接收累积的结构化反馈（附加到动态上下文之后，复用稳定前缀）。
 */
export class QualityRetryManager {
  constructor(private readonly policy: QualityRetryPolicy = DEFAULT_RETRY_POLICY) {}

  /**
   * 执行生成 + 质量重试循环。
   * generate(feedback) → { response, quality, repetition }
   */
  async run<T extends QualityOutcome>(
    generate: (feedback: string | null) => Promise<T>,
    options: QualityRetryOptions<T> = {},
  ): Promise<{ final: RetryAttempt<T>; attempts: RetryAttempt<T>[]; degrade: DegradeDecision }> {
    const attempts: RetryAttempt<T>[] = [];
    let feedback: string | null = null;

    for (let attempt = 1; attempt <= this.policy.maxRetries + 1; attempt++) {
      const outcome = await generate(feedback);
      const accepted = options.accept
        ? options.accept(outcome)
        : isQualityAcceptable(outcome.quality, this.policy.acceptThreshold) && !outcome.repetition.needsRetry;
      const record: RetryAttempt<T> = {
        attempt,
        result: outcome,
        quality: outcome.quality,
        repetition: outcome.repetition,
        accepted,
      };
      attempts.push(record);
      if (accepted || attempt > this.policy.maxRetries) {
        return { final: record, attempts, degrade: decideDegrade(record) };
      }
      // 生成结构化反馈供下一次重试（只影响未提交草稿）
      const nextFeedback = options.feedback
        ? options.feedback(outcome)
        : buildRepetitionFeedback(outcome.repetition);
      if (!nextFeedback.trim()) {
        // 没有可执行的改写方向：再发一次相同请求只会得到相同结果
        return {
          final: record,
          attempts,
          degrade: {
            degraded: true,
            strategy: "none",
            message: "质量未达标，但没有可执行的改写反馈，已停止重试（避免重复请求同一提示词）",
          },
        };
      }
      feedback = nextFeedback;
    }
    // 不可达
    const last = attempts[attempts.length - 1];
    return { final: last, attempts, degrade: decideDegrade(last) };
  }
}

function decideDegrade(attempt: RetryAttempt<unknown>): DegradeDecision {
  if (attempt.accepted) return { degraded: false, strategy: "none", message: "质量达标" };
  // 降级策略：重复严重 → 仅呈现已验证结果；否则缩短叙述
  if (attempt.repetition.overall >= 0.85) {
    return {
      degraded: true,
      strategy: "facts_only",
      message: "重复度过高：已降级为仅呈现已验证的行动结果，不展示重复叙事",
    };
  }
  return {
    degraded: true,
    strategy: "shorten",
    message: "质量未达标：已缩短叙述；可调整叙事参数或更换模型",
  };
}

/** 降级执行：缩短叙述（取前两段）或仅呈现事实；对白不参与降级 */
export function applyDegrade(response: AIStoryResponse, decision: DegradeDecision): AIStoryResponse {
  if (!decision.degraded || decision.strategy === "none") return response;
  if (decision.strategy === "facts_only") {
    // 只清旁白；对白通道的结果独立有效（修前会把 dialogue 一并清空）
    return { ...response, narration: "" };
  }
  const paragraphs = response.narration.split(/\n+/).filter((p) => p.trim().length > 0);
  const shortened = paragraphs.slice(0, 2).join("\n");
  return { ...response, narration: shortened };
}
