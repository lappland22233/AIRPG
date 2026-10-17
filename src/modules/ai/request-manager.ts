/**
 * 请求管理：超时/取消/有限重试/指数退避/请求去重。
 * 与"质量重试"分离：网络重试可重发同一请求；质量重试只重跑叙事草稿（阶段 5）。
 */

import type { AdapterChatRequest, AdapterChatResult, AiProviderAdapter, TokenUsage } from "@/types/ai";
import { AiServiceError } from "@/types/ai";
import { errorMessage, isRetryable, sanitizeErrorMessage } from "./error-classifier";

export interface RequestOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  onRetry?: (attempt: number, error: AiServiceError, delayMs: number) => void;
}

export interface ManagedChatResult {
  content: string;
  usage?: TokenUsage;
  retryCount: number;
  durationMs: number;
}

/** 进行中的请求（按去重键） */
const inFlight = new Map<string, Promise<ManagedChatResult>>();

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AiServiceError("aborted", errorMessage("aborted"), undefined, false));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AiServiceError("aborted", errorMessage("aborted"), undefined, false));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 带重试的聊天请求。
 * dedupeKey 存在时，相同 key 的并发请求共享同一 Promise（请求去重）。
 */
export async function managedChat(
  adapter: AiProviderAdapter,
  request: AdapterChatRequest,
  signal: AbortSignal | undefined,
  options: RequestOptions = {},
): Promise<ManagedChatResult> {
  const maxRetries = options.maxRetries ?? 2;
  const baseDelay = options.baseDelayMs ?? 800;
  const startedAt = Date.now();
  let retryCount = 0;
  let lastError: AiServiceError | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) {
      throw new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
    }
    try {
      const result: AdapterChatResult = await adapter.chat(request, signal);
      return { content: result.content, usage: result.usage, retryCount, durationMs: Date.now() - startedAt };
    } catch (error) {
      const aiError =
        error instanceof AiServiceError
          ? error
          : // P2-11：未知错误不回显原始 message（可能含密钥/内部地址），走白名单摘要
            new AiServiceError("unknown", sanitizeErrorMessage((error as Error).message ?? String(error)), undefined, false);
      lastError = aiError;
      if (!isRetryable(aiError.type) || attempt === maxRetries || signal?.aborted) {
        throw aiError;
      }
      // 指数退避 + 抖动
      const backoff = baseDelay * 2 ** attempt;
      const jitter = backoff * 0.2 * Math.random();
      const waitMs = Math.round(backoff + jitter);
      options.onRetry?.(attempt + 1, aiError, waitMs);
      await delay(waitMs, signal);
      retryCount += 1;
    }
  }
  throw lastError ?? new AiServiceError("unknown", errorMessage("unknown"), undefined, false);
}

/** 去重聊天：相同 key 的并发调用共享结果 */
export function dedupedChat(
  adapter: AiProviderAdapter,
  request: AdapterChatRequest,
  signal: AbortSignal | undefined,
  options: RequestOptions & { dedupeKey?: string } = {},
): Promise<ManagedChatResult> {
  const { dedupeKey, ...rest } = options;
  if (!dedupeKey) return managedChat(adapter, request, signal, rest);
  const existing = inFlight.get(dedupeKey);
  if (existing) return existing;
  const promise = managedChat(adapter, request, signal, rest).finally(() => {
    inFlight.delete(dedupeKey);
  });
  inFlight.set(dedupeKey, promise);
  return promise;
}

/** 测试辅助：清空进行中请求 */
export function clearInFlightForTests(): void {
  inFlight.clear();
}
