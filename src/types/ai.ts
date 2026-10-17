/**
 * AI 服务层：供应商配置、模型能力、结构化输出、请求日志。
 */

import type { EntityId, EventId, QualityScore, TimelineId, TurnId, WorldId } from "./common";
import type { GameAction } from "./events";

export interface ModelProfile {
  id: string;
  providerId: string;
  modelName: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsJsonMode: boolean;
  supportsPromptCaching: boolean | "unknown";
  supportsStreaming: boolean;
  /** 每 1K tokens 价格；未填 = 未知 */
  inputPrice?: number;
  outputPrice?: number;
  cachedInputPrice?: number;
  currency: string;
}

export interface ProviderCacheConfig {
  supportsCaching: boolean | "unknown";
  minCacheableTokens?: number;
  cacheTtlSeconds?: number;
  /** 供应商特定缓存参数透传 */
  cacheParams?: Record<string, unknown>;
}

export interface AiConfig {
  id: EntityId;
  worldId?: WorldId;
  providerName: string;
  apiBaseUrl: string;
  /** 仅当用户选择本地保存时才非空；导出时剔除 */
  apiKey?: string;
  apiKeyStorage: "memory" | "local";
  modelName: string;
  requestTimeoutMs: number;
  maxOutputTokens: number;
  temperature: number;
  topP: number;
  streaming: boolean;
  jsonMode: boolean;
  /** 导出时剔除 Authorization 类 */
  customHeaders: Record<string, string>;
  extraParams: Record<string, unknown>;
  modelProfile: ModelProfile;
  cacheConfig: ProviderCacheConfig;
  createdAt: number;
  updatedAt: number;
}

/** AI 结构化输出（推荐格式） */
export interface AIStoryResponse {
  narration: string;
  dialogue?: Array<{ characterId: EntityId; text: string; emotion?: string }>;
  proposedEvents: Array<{
    type: string;
    actorId?: EntityId;
    targetIds?: EntityId[];
    payload: Record<string, unknown>;
    reason: string;
    importance: number;
  }>;
  suggestedChoices?: Array<{ id: string; text: string; action: GameAction }>;
  continuityNotes?: Array<{ subjectIds: EntityId[]; claim: string; sourceEventIds?: EventId[] }>;
  unresolvedQuestions?: string[];
  /**
   * 好感度变化建议：AI 根据本轮对话判断 NPC 对玩家好感的升降。
   * **不是事件提议**（不走四级权限），由引擎转译成 `FAVORABILITY_CHANGED` 落地。
   */
  favorDelta?: Array<{
    characterId: EntityId;
    /** 单条建议幅度，-10..10；引擎会截断 */
    delta: number;
    /** 变化理由（进日志与记忆） */
    reason?: string;
  }>;
}

/** 事件权限分级 */
export type EventPermissionTier = "auto" | "conditional" | "confirm" | "restricted";

export interface EventPermissionDecision {
  tier: EventPermissionTier;
  allowed: boolean;
  /** 需要用户确认时展示的说明 */
  confirmPrompt?: string;
  reason: string;
}

/** 供应商返回的用量（缺失字段 = 供应商未提供 = 未知） */
export interface TokenUsage {
  promptTokens?: number;
  completionTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
}

export interface RequestLog {
  id: string;
  requestId: string;
  worldId: WorldId;
  timelineId: TimelineId;
  turnId?: TurnId;
  providerId: string;
  modelName: string;
  promptVersion: string;
  usage: TokenUsage;
  durationMs: number;
  status: "success" | "error" | "aborted" | "timeout";
  errorType?: string;
  errorMessageSanitized?: string;
  retryCount: number;
  estimatedCost?: {
    input?: number;
    cachedInput?: number;
    output?: number;
    currency: string;
    /** false = 价格未知，不得显示为 0 */
    known: boolean;
  };
  qualityScore?: QualityScore;
  createdAt: number;
}

/** 供应商适配器接口 */
export interface AiProviderAdapter {
  readonly id: string;
  chat(request: AdapterChatRequest, signal?: AbortSignal): Promise<AdapterChatResult>;
  chatStream?(request: AdapterChatRequest, signal?: AbortSignal): AsyncIterable<AdapterStreamChunk>;
}

export interface AdapterChatRequest {
  model: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  jsonMode: boolean;
  stream: boolean;
  extraParams?: Record<string, unknown>;
  cacheParams?: Record<string, unknown>;
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
  customHeaders?: Record<string, string>;
}

export interface AdapterChatResult {
  content: string;
  usage?: TokenUsage;
  raw?: unknown;
}

export interface AdapterStreamChunk {
  delta: string;
  usage?: TokenUsage;
  done: boolean;
}

/** AI 错误分类 */
export type AiErrorType =
  | "timeout"
  | "aborted"
  | "network"
  | "cors"
  | "http_400"
  | "http_401"
  | "http_403"
  | "http_404"
  | "http_429"
  | "http_5xx"
  | "empty_response"
  | "invalid_json"
  | "truncated_output"
  | "schema_violation"
  | "unsupported_param"
  | "context_overflow"
  | "unknown";

export class AiServiceError extends Error {
  constructor(
    public readonly type: AiErrorType,
    message: string,
    public readonly status?: number,
    public readonly retryable: boolean = false,
  ) {
    super(message);
    this.name = "AiServiceError";
  }
}
