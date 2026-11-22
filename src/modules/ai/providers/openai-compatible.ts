/**
 * OpenAI 兼容 Chat Completions 适配器（默认供应商适配器）。
 * 其他接口形态（Responses API 等）通过适配器注册机制接入，不强行混入此类。
 */

import type {
  AdapterChatRequest,
  AdapterChatResult,
  AdapterStreamChunk,
  AiProviderAdapter,
} from "@/types/ai";
import { classifyHttpStatus, errorMessage, sanitizeErrorMessage, toAiError } from "../error-classifier";
import { SseParser, extractDeltaFromChunk, extractFromCompletion, normalizeUsage } from "../sse-parser";
import type { TokenUsage } from "@/types/ai";
import { AiServiceError } from "@/types/ai";
import { isEncryptedKey } from "../secure-config";
import { proxyFetch, proxyFetchStream } from "../electron-fetch-proxy";

/**
 * C13：timeoutMs 兜底默认。
 * 修前 `setTimeout(..., request.timeoutMs)` 在 timeoutMs 为 undefined 时会被当作 0 → **立即中止**，
 * 表现为「请求刚发出就超时」的假象；为 0/负数/NaN 时同样会立即触发。统一用正数兜底。
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
function resolveTimeoutMs(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
}

export class OpenAICompatibleAdapter implements AiProviderAdapter {
  readonly id = "openai-compatible";

  constructor(private readonly config: { baseUrl: string; apiKey: string }) {}

  private endpoint(): string {
    const base = this.config.baseUrl.replace(/\/+$/, "");
    return `${base}/chat/completions`;
  }

  /**
   * 请求头：**优先使用请求级 apiKey**。
   *
   * 修前只读构造时的 `this.config.apiKey`，而密钥在「仅会话内存」策略下并不写进配置记录
   * （`ai-config-store.saveConfig` 会 delete apiKey），于是游戏内每次请求都不带 Authorization
   * ——静默 401、叙事永远回退本地。`AiService` 一直在请求里传 `apiKey: resolveApiKey(config)`，
   * 但此前是**死参数**。
   */
  private headers(request: AdapterChatRequest, extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...extra,
    };
    const apiKey = request.apiKey && !isEncryptedKey(request.apiKey) ? request.apiKey : this.config.apiKey;
    if (apiKey && !isEncryptedKey(apiKey)) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  private body(request: AdapterChatRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: request.messages,
      stream: request.stream,
    };
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.topP !== undefined) body.top_p = request.topP;
    if (request.reasoningEffort !== undefined) body.reasoning_effort = request.reasoningEffort;
    if (request.stream) body.stream_options = { include_usage: true };
    if (request.jsonMode) body.response_format = { type: "json_object" };
    // 供应商缓存参数透传（如 prompt_cache_key 等）
    if (request.cacheParams) Object.assign(body, request.cacheParams);
    if (request.extraParams) Object.assign(body, request.extraParams);
    // Protocol-owned fields cannot be replaced by arbitrary provider extras.
    body.model = request.model;
    body.messages = request.messages;
    body.stream = request.stream;
    // C13：max_tokens / tools 的唯一构造点（此前上方重复设置过一次，且未处理 max_completion_tokens 与工具清理）。
    if (request.maxTokens !== undefined) {
      if (body.max_completion_tokens !== undefined) { body.max_completion_tokens = request.maxTokens; delete body.max_tokens; }
      else body.max_tokens = request.maxTokens;
    }
    if (request.tools?.length) { body.tools = request.tools; body.tool_choice = request.toolChoice ?? "auto"; }
    else { delete body.tools; delete body.tool_choice; }
    return body;
  }

  async chat(request: AdapterChatRequest, signal?: AbortSignal): Promise<AdapterChatResult> {
    const controller = new AbortController();
    const timeoutMs = resolveTimeoutMs(request.timeoutMs);
    const timeout = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeout);
        throw new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await proxyFetch(this.endpoint(), {
        method: "POST",
        headers: this.headers(request, request.customHeaders),
        body: JSON.stringify(this.body(request)),
        signal: controller.signal,
        timeoutMs,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const type = response.status === 400 && /tool|function[_ -]?call/i.test(text) ? "unsupported_param" : classifyHttpStatus(response.status);
        throw new AiServiceError(
          type,
          `HTTP ${response.status}: ${sanitizeErrorMessage(text || response.statusText, this.config.apiKey)}`,
          response.status,
          type === "http_429" || type === "http_5xx",
        );
      }
      const json = (await response.json()) as unknown;
      const { content, usage, toolCalls, finishReason } = extractFromCompletion(json);
      // C13：先判截断（finish_reason==="length"）再判空响应——被 Token 上限截断时应报 truncated_output，
      // 不能把截断产生的空/半截内容误判为 empty_response（后者 retryable=true 会触发无意义重试）。
      if (finishReason === "length") throw new AiServiceError("truncated_output", errorMessage("truncated_output"), undefined, false);
      if (!content && !toolCalls?.length) throw new AiServiceError("empty_response", errorMessage("empty_response"), undefined, true);
      return { content, toolCalls, finishReason, usage: normalizeUsage(usage), raw: json };
    } catch (error) {
      throw toAiError(controller.signal.aborted ? controller.signal.reason ?? error : error, this.config.apiKey);
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async *chatStream(request: AdapterChatRequest, signal?: AbortSignal): AsyncIterable<AdapterStreamChunk> {
    const controller = new AbortController();
    const timeoutMs = resolveTimeoutMs(request.timeoutMs);
    const timeout = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeout);
        throw new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await proxyFetchStream(this.endpoint(), {
        method: "POST",
        headers: this.headers(request, request.customHeaders),
        body: JSON.stringify(this.body(request)),
        signal: controller.signal,
        timeoutMs,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const type = response.status === 400 && /tool|function[_ -]?call/i.test(text) ? "unsupported_param" : classifyHttpStatus(response.status);
        throw new AiServiceError(
          type,
          `HTTP ${response.status}: ${sanitizeErrorMessage(text || response.statusText, this.config.apiKey)}`,
          response.status,
          type === "http_429" || type === "http_5xx",
        );
      }
      if (!response.body) throw new AiServiceError("network", errorMessage("network"), undefined, true);

      const reader = response.body.getReader();
      let reachedEof = false;
      try {
        const decoder = new TextDecoder();
        const parser = new SseParser();
        let usage: TokenUsage | undefined = undefined;
        let done = false;

        while (!done) {
          const { value, done: streamDone } = await reader.read();
          if (streamDone) { reachedEof = true; break; }
          const chunk = decoder.decode(value, { stream: true });
          for (const event of parser.feed(chunk)) {
            const parsed = extractDeltaFromChunk(event.data);
            if (parsed.usage) { usage = normalizeUsage(parsed.usage); yield { delta: "", done: false, usage }; }
            if (parsed.delta || parsed.toolCalls || parsed.finishReason) yield { delta: parsed.delta, toolCalls: parsed.toolCalls, finishReason: parsed.finishReason, done: false };
            if (parsed.done) done = true;
          }
        }
        for (const event of parser.flush()) {
          const parsed = extractDeltaFromChunk(event.data);
          if (parsed.usage) { usage = normalizeUsage(parsed.usage); yield { delta: "", done: false, usage }; }
          if (parsed.delta || parsed.toolCalls || parsed.finishReason) yield { delta: parsed.delta, toolCalls: parsed.toolCalls, finishReason: parsed.finishReason, done: false };
        }
        yield { delta: "", done: true, usage };
      } finally {
        if (!reachedEof) void reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } catch (error) {
      throw toAiError(controller.signal.aborted ? controller.signal.reason ?? error : error, this.config.apiKey);
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }
}
