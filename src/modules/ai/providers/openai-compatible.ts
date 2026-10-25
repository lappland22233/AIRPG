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
    const apiKey = request.apiKey || this.config.apiKey;
    if (apiKey) {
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
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.jsonMode) body.response_format = { type: "json_object" };
    // 供应商缓存参数透传（如 prompt_cache_key 等）
    if (request.cacheParams) Object.assign(body, request.cacheParams);
    if (request.extraParams) Object.assign(body, request.extraParams);
    return body;
  }

  async chat(request: AdapterChatRequest, signal?: AbortSignal): Promise<AdapterChatResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), request.timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeout);
        throw new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await fetch(this.endpoint(), {
        method: "POST",
        headers: this.headers(request, request.customHeaders),
        body: JSON.stringify(this.body(request)),
        signal: controller.signal,
      });
      if (!response.ok) {
        const type = classifyHttpStatus(response.status);
        const text = await response.text().catch(() => "");
        throw new AiServiceError(
          type,
          `HTTP ${response.status}: ${sanitizeErrorMessage(text || response.statusText, this.config.apiKey)}`,
          response.status,
          type === "http_429" || type === "http_5xx",
        );
      }
      const json = (await response.json()) as unknown;
      const { content, usage } = extractFromCompletion(json);
      if (!content) throw new AiServiceError("empty_response", errorMessage("empty_response"), undefined, true);
      return { content, usage: normalizeUsage(usage), raw: json };
    } catch (error) {
      throw toAiError(error, this.config.apiKey);
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  async *chatStream(request: AdapterChatRequest, signal?: AbortSignal): AsyncIterable<AdapterStreamChunk> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), request.timeoutMs);
    const onAbort = (): void => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timeout);
        throw new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const response = await fetch(this.endpoint(), {
        method: "POST",
        headers: this.headers(request, request.customHeaders),
        body: JSON.stringify(this.body(request)),
        signal: controller.signal,
      });
      if (!response.ok) {
        const type = classifyHttpStatus(response.status);
        const text = await response.text().catch(() => "");
        throw new AiServiceError(
          type,
          `HTTP ${response.status}: ${sanitizeErrorMessage(text || response.statusText, this.config.apiKey)}`,
          response.status,
          type === "http_429" || type === "http_5xx",
        );
      }
      if (!response.body) throw new AiServiceError("network", errorMessage("network"), undefined, true);

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      let usage: TokenUsage | undefined = undefined;
      let done = false;

      while (!done) {
        const { value, done: streamDone } = await reader.read();
        if (streamDone) break;
        const chunk = decoder.decode(value, { stream: true });
        for (const event of parser.feed(chunk)) {
          const parsed = extractDeltaFromChunk(event.data);
          if (parsed.usage) usage = normalizeUsage(parsed.usage);
          if (parsed.delta) yield { delta: parsed.delta, done: false };
          if (parsed.done) done = true;
        }
      }
      for (const event of parser.flush()) {
        const parsed = extractDeltaFromChunk(event.data);
        if (parsed.usage) usage = normalizeUsage(parsed.usage);
        if (parsed.delta) yield { delta: parsed.delta, done: false };
      }
      yield { delta: "", done: true, usage };
    } catch (error) {
      throw toAiError(error, this.config.apiKey);
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }
}
