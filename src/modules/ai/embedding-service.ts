import type { AgentBudget } from "./agent-runtime";
import { estimateTokens } from "./context-builder";
import { AiServiceError } from "@/types/ai";
/** OpenAI-compatible optional embeddings endpoint. Vectors remain in IndexedDB; API credentials do not. */

import type { AiConfig, RequestDiagnostics, TokenUsage, TurnId } from "@/types";
import { modelNameForTask } from "./ai-config-resolver";
import { resolveApiKey } from "./secure-config";
import { toAiError } from "./error-classifier";
import { writeRequestLog } from "./request-log";
import { proxyFetch } from "./electron-fetch-proxy";

export interface EmbeddingResult {
  vectors: number[][];
  modelName: string;
  usage: TokenUsage;
}

class EmbeddingResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingResponseError";
  }
}

function parseUsage(value: unknown): TokenUsage {
  if (!value || typeof value !== "object") return {};
  const usage = value as Record<string, unknown>;
  return typeof usage.prompt_tokens === "number" && Number.isFinite(usage.prompt_tokens)
    ? { promptTokens: usage.prompt_tokens }
    : {};
}

export async function createEmbeddings(options: {
  config: AiConfig;
  texts: string[];
  worldId: string;
  timelineId: string;
  turnId?: TurnId;
  signal?: AbortSignal;
  budget?: AgentBudget;
}): Promise<EmbeddingResult> {
  const { config, texts, worldId, timelineId, signal } = options;
  if (texts.length === 0) return { vectors: [], modelName: modelNameForTask(config, "embedding"), usage: {} };
  if (texts.length > 64 || texts.some((text) => !text.trim() || text.length > 8000)) {
    throw new Error("向量输入为空或超过单次请求上限");
  }

  const inputEstimate = estimateTokens(texts.join("\n"));
  const step = options.budget?.claim("embedding", inputEstimate, 0, signal);
  const modelName = modelNameForTask(config, "embedding");
  const startedAt = Date.now();
  const diagnostics: RequestDiagnostics = {
    prompt: [{ role: "user", content: JSON.stringify({ model: modelName, inputs: texts.map((text) => text.slice(0, 240)) }) }],
    responseText: "",
    localParse: "等待向量响应",
  };
  const controller = new AbortController();
  const timeoutMs = options.budget
    ? Math.max(1, Math.min(config.requestTimeoutMs, options.budget.limits.maxDurationMs - (Date.now() - options.budget.startedAt)))
    : config.requestTimeoutMs;
  const timeout = setTimeout(() => controller.abort(new DOMException("timeout", "TimeoutError")), timeoutMs);
  const abort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) controller.abort(signal.reason);
  else signal?.addEventListener("abort", abort, { once: true });

  let usage: TokenUsage = {};
  try {
    const headers: Record<string, string> = { ...config.customHeaders, "Content-Type": "application/json" };
    const apiKey = resolveApiKey(config);
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const baseUrl = config.apiBaseUrl.replace(/\/+$/, "");
    const response = await proxyFetch(`${baseUrl}/embeddings`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: modelName, input: texts }),
      signal: controller.signal,
      timeoutMs,
    });
    if (!response.ok) throw new Error(`向量服务返回 HTTP ${response.status}`);
    const raw = await response.json() as unknown;
    const root = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
    usage = parseUsage(root.usage);
    options.budget?.account(usage.promptTokens !== undefined ? { ...usage, completionTokens: 0 } : usage, inputEstimate);
    const data = Array.isArray(root.data) ? root.data : [];
    const vectors = data.map((item) => {
      const embedding = item && typeof item === "object" ? (item as Record<string, unknown>).embedding : undefined;
      if (!Array.isArray(embedding) || embedding.length < 1 || embedding.length > 4096 ||
          embedding.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
        throw new EmbeddingResponseError("向量服务返回了格式无效的向量");
      }
      return embedding as number[];
    });
    if (vectors.length !== texts.length || vectors.some((vector) => vector.length !== vectors[0]?.length)) {
      throw new EmbeddingResponseError("向量服务返回的条目数或向量维度不匹配");
    }
    diagnostics.responseText = `${vectors.length} 条向量，维度 ${vectors[0]?.length ?? 0}`;
    diagnostics.localParse = "向量数量、维度与有限数值校验通过。";
    const log = await writeRequestLog({
      worldId,
      timelineId,
      turnId: options.turnId,
      providerId: config.providerName,
      modelName,
      promptVersion: "embedding-v1",
      channel: "embedding",
      agentRunId: options.budget?.id, agentStep: step, agentElapsedMs: options.budget ? Date.now() - options.budget.startedAt : undefined,
      usage,
      durationMs: Date.now() - startedAt,
      status: "success",
      retryCount: 0,
      diagnostics,
    });
    if (options.budget) options.budget.logs.push(log);
    return { vectors, modelName, usage };
  } catch (error) {
    if (!usage?.promptTokens) {
      options.budget?.refund(inputEstimate);
    }
    const aiError = toAiError(error, resolveApiKey(config) || undefined);
    const validationError = error instanceof EmbeddingResponseError ? error.message : undefined;
    diagnostics.localParse = validationError
      ? `向量响应校验失败：${validationError}`
      : `向量请求失败：${aiError.type} · ${aiError.message}`;
    const log = await writeRequestLog({
      worldId,
      timelineId,
      turnId: options.turnId,
      providerId: config.providerName,
      modelName,
      promptVersion: "embedding-v1",
      channel: "embedding",
      agentRunId: options.budget?.id, agentStep: step, agentElapsedMs: options.budget ? Date.now() - options.budget.startedAt : undefined,
      usage,
      durationMs: Date.now() - startedAt,
      status: aiError.type === "aborted" ? "aborted" : aiError.type === "timeout" ? "timeout" : "error",
      retryCount: 0,
      diagnostics,
      errorType: aiError.type,
      errorMessageSanitized: aiError.message,
    });
    if (options.budget) options.budget.logs.push(log);
    if (signal?.aborted) throw new AiServiceError("aborted", "请求已取消。");
    throw new Error(`语义向量不可用：${validationError ?? aiError.message}`);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}
