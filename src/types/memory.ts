/**
 * 记忆系统：结构化长期记忆、摘要、近期上下文。
 */

import type { EntityId, EventId, Importance, TimelineId, TurnId, WorldId } from "./common";

export type MemorySensitivity = "low" | "medium" | "high";
export type ContextLength = "low" | "medium" | "high";
export type ErrorCorrectionMode = "reflection" | "context";
export type CorrectionScope = "game" | "memory";

/** Persistent, world-scoped prompt guidance generated from a reviewed failure. */
export interface MemoryPromptCorrection {
  id: string;
  issueId: string;
  scope: CorrectionScope;
  instruction: string;
  createdAt: number;
  /** 产生该纠正规则的时间线（可选，用于跨分支过滤） */
  timelineId?: string;
  turnId?: TurnId;
  sourceSeq?: number;
}

/** Timeline-scoped issue injected into prompts until one successful generation. */
export interface ContextCorrectionIssue {
  id: string;
  turnId?: TurnId;
  sourceSeq?: number;
  scope: CorrectionScope;
  summary: string;
  createdAt: number;
}

export type MemoryStatus = "active" | "superseded" | "disputed";
export type FactKind = "certain" | "belief" | "rumor" | "speculation";

/** 第三层：结构化长期记忆 */
export interface MemoryRecord {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  category: string;
  subjectIds: EntityId[];
  relatedEntityIds: EntityId[];
  content: string;
  sourceEventIds: EventId[];
  /** 0-1 */
  confidence: number;
  /** 0-1，检索权重用 */
  importance: number;
  importanceLevel: Importance;
  factKind: FactKind;
  createdAt: number;
  lastAccessedAt?: number;
  /** 世界内时间 */
  validFrom: number;
  validUntil?: number;
  /** 来源事件的最大 seq（用于 currentSeq 过滤，避免检索到未来记忆） */
  sourceSeq?: number;
  status: MemoryStatus;
  supersededBy?: string;
  tags: string[];
  /** 可选语义检索向量；仅在用户启用并配置 embeddings 模型后生成。 */
  embedding?: number[];
  embeddingModelName?: string;
}

/** 第四层：摘要（仅检索辅助，不是事实来源） */
export interface SummaryRecord {
  id: string;
  worldId: WorldId;
  timelineId: TimelineId;
  fromSeq: number;
  toSeq: number;
  turnRange: [TurnId, TurnId];
  content: string;
  /** 关键事实必须已存在于 L2/L3 */
  keyFacts: string[];
  createdAt: number;
  sourceEventIds: EventId[];
}

/** 第四层：近期上下文 */
export interface RecentContext {
  worldId: WorldId;
  timelineId: TimelineId;
  lastTurns: Array<{
    turnId: TurnId;
    narrationSummary: string;
    playerAction: string;
    eventIds: EventId[];
  }>;
  currentScene: {
    locationId: EntityId;
    npcIds: EntityId[];
    mood?: string;
  };
  unresolvedQuestions: string[];
  lastNarrativeStyle: {
    mode: string;
    openingPattern?: string;
    sensoryNotes?: string[];
  };
  updatedAt: number;
}

/** 记忆检索请求 */
export interface RetrievalQuery {
  worldId: WorldId;
  timelineId: TimelineId;
  entityIds: EntityId[];
  keywords: string[];
  questIds: EntityId[];
  locationIds: EntityId[];
  currentSeq: number;
  /** Current world time in minutes; omitted by older callers if unknown. */
  currentWorldTime?: number;
  /** 自适应 recency 窗口（分钟）；缺省由检索引擎根据索引范围计算 */
  adaptiveRecencyWindow?: number;
  topK: number;
}

/** 检索结果（含解释，供调试面板） */
export interface RetrievalHit {
  memory: MemoryRecord;
  score: number;
  breakdown: {
    relevance: number;
    importance: number;
    recency: number;
    causalRelevance: number;
    entityMatch: number;
    /** 仅启用 embeddings 时存在；余弦相似度 0..1。 */
    semanticRelevance?: number;
  };
}

export interface RetrievalResult {
  hits: RetrievalHit[];
  /** 被排除的记忆及原因 */
  excluded: Array<{ memoryId: string; reason: string }>;
  durationMs: number;
  scannedCount: number;
}
