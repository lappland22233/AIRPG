/**
 * 质量重试管理：与网络重试分离。
 * - 网络重试：重发同一请求（request-manager 负责）。
 * - 质量重试：只重跑未提交的叙事草稿；已提交的事实不得因重写改变。
 * 默认最多两次质量重试；仍不合格则降级（缩短叙述/仅呈现已验证结果）。
 */

import type { AIStoryResponse } from "@/types";
import type { QualityScore } from "@/types";
import { buildRepetitionFeedback, type RepetitionReport } from "./repetition-detector";
import { isQualityAcceptable } from "./quality-scorer";

export interface QualityRetryPolicy {
  maxRetries: number;   // 默认 2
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
  async run<T extends { response: AIStoryResponse }>(
    generate: (feedback: string | null) => Promise<{ response: AIStoryResponse; quality: QualityScore; repetition: RepetitionReport }>,
  ): Promise<{ final: RetryAttempt<T>; attempts: RetryAttempt<T>[]; degrade: DegradeDecision }> {
    const attempts: RetryAttempt<T>[] = [];
    let feedback: string | null = null;

    for (let attempt = 1; attempt <= this.policy.maxRetries + 1; attempt++) {
      const outcome = await generate(feedback);
      const accepted = isQualityAcceptable(outcome.quality, this.policy.acceptThreshold) && !outcome.repetition.needsRetry;
      const record: RetryAttempt<T> = {
        attempt,
        result: outcome as unknown as T,
        quality: outcome.quality,
        repetition: outcome.repetition,
        accepted,
      };
      attempts.push(record);
      if (accepted || attempt > this.policy.maxRetries) {
        return { final: record, attempts, degrade: decideDegrade(record) };
      }
      // 生成结构化反馈供下一次重试（只影响未提交草稿）
      feedback = buildRepetitionFeedback(outcome.repetition);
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

/** 降级执行：缩短叙述（取前两段）或仅呈现事实 */
export function applyDegrade(response: AIStoryResponse, decision: DegradeDecision): AIStoryResponse {
  if (!decision.degraded) return response;
  if (decision.strategy === "facts_only") {
    return { ...response, narration: "", dialogue: [], proposedEvents: response.proposedEvents };
  }
  const paragraphs = response.narration.split(/\n+/).filter((p) => p.trim().length > 0);
  const shortened = paragraphs.slice(0, 2).join("\n");
  return { ...response, narration: shortened };
}
