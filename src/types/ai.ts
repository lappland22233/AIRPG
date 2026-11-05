/**
 * AI 服务层：供应商配置、模型能力、结构化输出、请求日志。
 */

import type { EntityId, EventId, Importance, QualityScore, TimelineId, TurnId, WorldId } from "./common";
import type { GameAction } from "./events";

export type ReasoningEffort = "low" | "medium" | "high";
export type AiTask = "narration" | "dialogue" | "interaction" | "memory" | "npcAgency" | "summary" | "embedding" | "worldGen" | "trade" | "world-validation";
/** 向量嵌入不产生聊天输出，因而没有输出 token 上限。 */
export type AiTextTask = Exclude<AiTask, "embedding">;
export type TaskReasoningEffort = ReasoningEffort | "provider-default";

export interface ModelProfile {
  id: string;
  providerId: string;
  modelName: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsJsonMode: boolean;
  supportsPromptCaching: boolean | "unknown";
  supportsStreaming: boolean;
  supportsTools?: boolean | "unknown";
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
  /** 通用思考强度；不设置时遵循服务商默认值 */
  reasoningEffort?: ReasoningEffort;
  /** 各 AI 任务可单独选择模型；留空时沿用 modelName，仍使用同一服务商、接口地址与密钥。 */
  taskModels?: Partial<Record<AiTask, string>>;
  /** 各文本任务的单次输出上限；未设置时沿用通用上限。 */
  taskMaxOutputTokens?: Partial<Record<AiTextTask, number>>;
  /** 对白输出人数及每条长度；旧配置未设置时使用默认值。 */
  dialogueMaxSpeakers?: number;
  dialogueMaxCharacters?: number;
  /** 通道覆盖；provider-default 可显式忽略通用强度 */
  taskReasoningEffort?: Partial<Record<AiTask, TaskReasoningEffort>>;
  /** Master switch for per-world scheduled memory maintenance. Failure correction is independent. */
  memoryAutoManagement?: boolean;
  /** 启用后，调用配置的 embeddings 接口为新记忆建立向量并参与语义检索。 */
  aiEmbeddings?: boolean;
  /** 启用后，定期摘要使用配置的聊天模型；摘要只辅助检索，不作为事实来源。 */
  aiSummaries?: boolean;
  streaming: boolean;
  jsonMode: boolean;
  /** 导出时剔除 Authorization 类 */
  customHeaders: Record<string, string>;
  extraParams: Record<string, unknown>;
  modelProfile: ModelProfile;
  cacheConfig: ProviderCacheConfig;
  /** Legacy split/combined values are accepted on input and normalized to agent. */
  narrativeMode?: "agent" | "split" | "combined";
  agentConfig?: Partial<AgentLimits>;
  createdAt: number;
  updatedAt: number;
}

/** 对白通道输出：只含在场 NPC 台词与好感度建议 */
export interface DialogueLine {
  characterId: EntityId;
  text: string;
  emotion?: string;
}

export interface DialogueResponse {
  lines: DialogueLine[];
  favorDelta?: FavoriteDelta[];
  /** 对话中的可选内置行动；只展示为玩家选择，不会由台词直接改状态。 */
  suggestedChoices?: AiActionChoice[];
}

export interface AIInteractionResponse {
  proposedEvents: AIStoryResponse["proposedEvents"];
  suggestedChoices?: AiActionChoice[];
}

export interface AiActionChoice {
  id: string;
  text: string;
  action: {
    type: string;
    actorId?: EntityId;
    targetIds?: EntityId[];
    parameters?: Record<string, unknown>;
  };
}

/** 好感度变化建议（对白通道专用；不是事件提议） */
export interface FavoriteDelta {
  characterId: EntityId;
  /**
   * 单条建议幅度；上限以引擎 `MAX_RELATION_DELTA` 为单一来源（output-schema 与
   * sanitizeFavorDelta 均从该常量取值/截断），引擎会截断到 ±MAX_RELATION_DELTA。
   */
  delta: number;
  /** 变化理由（进日志与记忆） */
  reason?: string;
}

/** AI 结构化输出（单次模式 + 拆分模式的合并结果；推荐格式） */
export interface AIStoryResponse {
  narration: string;
  dialogue?: DialogueLine[];
  proposedEvents: Array<{
    type: string;
    actorId?: EntityId;
    targetIds?: EntityId[];
    payload: Record<string, unknown>;
    reason: string;
    /**
     * 重要性等级（与记忆系统 importanceLevel、引擎 ProposedEvent.importance 一致）。
     * 全链路以字符串等级 "S"|"A"|"B"|"C" 为准；模型若返回 0-1 数值，由 output-validator
     * 的 normalizeImportance 作为内部转换兜底映射为等级。
     */
    importance: Importance;
  }>;
  suggestedChoices?: AiActionChoice[];
  continuityNotes?: Array<{ subjectIds: EntityId[]; claim: string; sourceEventIds?: EventId[] }>;
  unresolvedQuestions?: string[];
  /**
   * 好感度变化建议：AI 根据本轮对话判断 NPC 对玩家好感的升降。
   * **不是事件提议**（不走四级权限），由引擎转译成 `FAVORABILITY_CHANGED` 落地。
   */
  favorDelta?: FavoriteDelta[];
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
  /** 调用通道（拆分后可区分旁白/对白成本；旧记录无此字段 = 未知） */
  channel?: "narration" | "dialogue" | "interaction" | "combined" | "world-gen" | "trade" | "memory" | "npc-agency" | "summary" | "embedding" | "world-validation";
  usage: TokenUsage;
  durationMs: number;
  /** 首个非空流式输出到达时间；非流式调用或供应商未流式输出时未知 */
  timeToFirstTokenMs?: number;
  /** 从首个输出片段到流结束的时间；用于计算实际输出 token/s */
  generationDurationMs?: number;
  /** 本地调试快照；仅写入本机 IndexedDB，调用记录总量按 20 MB 字节预算保留 */
  diagnostics?: RequestDiagnostics;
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
  agentRunId?: string;
  agentStep?: number;
  agentElapsedMs?: number;
  agentProtocol?: "native" | "json";
  toolCalls?: number;
  usageEstimated?: boolean;
  createdAt: number;
}

export interface RequestDiagnostics {
  prompt: ChatMessage[];
  responseText: string;
  localParse: string;
  truncated?: boolean;
  /** 本地叙事一致性检查发现的问题；这些是模型输出的诊断，不是权威世界事实。 */
  narrativeConflicts?: Array<{
    id?: string;
    turnId?: TurnId;
    createdAt?: number;
    kind: string;
    detail: string;
    action: "reject" | "revise";
  }>;
  /** 记忆整理 AI 将叙事冲突与当前批次记忆对照后的只读反思记录。 */
  narrativeConflictReflections?: Array<{
    conflictId: string;
    relatedMemoryIds: string[];
    assessment: string;
  }>;
  /** Independent current-turn world verifier findings; they are diagnostic, never world facts. */
  worldValidationFindings?: WorldValidationFinding[];
}

export type ProposalOrigin = "npcAgency" | "interaction" | "dialogue";

export interface WorldValidationFinding {
  severity: "hard" | "uncertain";
  target: "narration" | "dialogue" | "proposal" | "turn";
  kind: string;
  detail: string;
  evidence: string;
  correction?: string;
  /** Zero-based index in generatedTurn.proposedEvents; the host owns origin metadata. */
  proposalIndex?: number;
}

/** 供应商适配器接口 */
export interface AiProviderAdapter {
  readonly id: string;
  chat(request: AdapterChatRequest, signal?: AbortSignal): Promise<AdapterChatResult>;
  chatStream?(request: AdapterChatRequest, signal?: AbortSignal): AsyncIterable<AdapterStreamChunk>;
}

export interface AgentLimits {
  maxRequests: number;
  maxStepsPerAgent: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxTotalTokens: number;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}
export interface ToolDefinition {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface AdapterChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  temperature?: number;
  topP?: number;
  reasoningEffort?: ReasoningEffort;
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
  toolCalls?: ToolCall[];
  finishReason?: string;
  usage?: TokenUsage;
  raw?: unknown;
}

export interface AdapterStreamChunk {
  delta: string;
  toolCalls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>;
  finishReason?: string;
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
  | "agent_budget"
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
