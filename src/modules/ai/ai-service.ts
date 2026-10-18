/**
 * AI 服务编排（阶段 5 完整版）：
 * 叙事导演 → 记忆检索 → 上下文组装（预算/降级）→ 请求（适配器 + 网络重试）
 * → 解析 → 输出校验 → 冲突检查 → 重复检测/质量评分 → 有限质量重试 → 降级 → 日志。
 * 质量重试只重跑未提交的叙事草稿，不重复执行任何游戏行动。
 */

import type { AiConfig, GameAction, QualityScore, RequestLog, RetrievalQuery, TokenUsage } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { createAdapter } from "./providers/adapter-registry";
import { managedChat } from "./request-manager";
import { buildStablePrefixMessage, buildStateSceneText, PROMPT_VERSION } from "./prompt-builder";
import { assembleContext, type AssembledContext } from "./context-builder";
import { parseStoryResponse, validateProposals, type ValidatedProposal } from "./output-validator";
import { resolveApiKey } from "./secure-config";
import { errorMessage, toAiError } from "./error-classifier";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { memoryService } from "@/modules/memory/memory-service";
import { checkConflicts, type ConflictReport } from "@/modules/memory/conflict-checker";
import { AiServiceError } from "@/types/ai";
import { estimateCost } from "./token-stats";
import { providerCacheTracker, contextCache, contextCacheKey, cacheParamsFor } from "./cache-manager";
import {
  computeNarrativeState,
  decideDirection,
} from "@/modules/narrative/narrative-director";
import {
  detectRepetition,
  type NarrativeSample,
  type RepetitionReport,
} from "@/modules/narrative/repetition-detector";
import { scoreNarrative } from "@/modules/narrative/quality-scorer";
import { QualityRetryManager, applyDegrade, type DegradeDecision } from "@/modules/narrative/retry-manager";
import { styleDirectives } from "@/modules/narrative/style-controller";
import type { PromptMessage } from "./prompt-builder";
import { findPlayer } from "@/modules/engine/state-utils";

export interface GenerateRequest {
  state: GameState;
  action: GameAction;
  config: AiConfig;
  signal?: AbortSignal;
  /** 流式增量回调（仅首次尝试） */
  onDelta?: (delta: string) => void;
  /** 近期叙事样本（重复检测/停滞判定的历史窗口） */
  narrativeHistory?: NarrativeSample[];
  /** 质量重试策略（默认最多 2 次） */
  retryPolicy?: { maxRetries: number; acceptThreshold: number };
  /** 插件叙事钩子（before_generate）追加的提示词文本；参与上下文缓存键 */
  promptAddendum?: string;
}

export interface GenerateResult {
  raw: string;
  response: ReturnType<typeof parseStoryResponse>;
  validated: ValidatedProposal;
  conflicts: ConflictReport;
  repetition: RepetitionReport;
  quality: QualityScore;
  /** 质量重试次数（0 = 首次即达标） */
  qualityRetries: number;
  degrade: DegradeDecision;
  log: RequestLog;
  context: AssembledContext;
  /** 叙事导演决策（调试可见） */
  direction: { mode: string; directive: string; reason: string };
}

export class AiService {
  /**
   * 生成叙事（结构化输出 + 质量控制全流程）。
   *
   * 失败也会落一条请求日志（P3 遗留项：修前只有成功路径写日志，排障时没有任何失败记录；
   * 用量面板也因此看不到失败调用的 token 消耗）。
   */
  async generate(request: GenerateRequest): Promise<GenerateResult> {
    const startedAt = Date.now();
    try {
      return await this.generateInner(request);
    } catch (error) {
      await this.logFailure(request, error, Date.now() - startedAt);
      throw error;
    }
  }

  /** 失败日志：只记录分类与脱敏摘要，绝不回显供应商原文 */
  private async logFailure(request: GenerateRequest, error: unknown, durationMs: number): Promise<void> {
    const aiError = toAiError(error, resolveApiKey(request.config) || undefined);
    const status: RequestLog["status"] =
      aiError.type === "aborted" ? "aborted" : aiError.type === "timeout" ? "timeout" : "error";
    await this.writeLog({
      worldId: request.state.worldId,
      timelineId: request.state.timelineId,
      turnId: request.action.turnId,
      providerId: request.config.providerName,
      modelName: request.config.modelName,
      promptVersion: PROMPT_VERSION,
      usage: {},
      durationMs,
      status,
      retryCount: 0,
      errorType: aiError.type,
      errorMessageSanitized: aiError.message,
    });
  }

  private async generateInner(request: GenerateRequest): Promise<GenerateResult> {
    const { state, action, config, signal, onDelta } = request;
    const history = request.narrativeHistory ?? [];

    // ---- 叙事导演：决定本轮模式与指令 ----
    const narrativeState = computeNarrativeState(state, history, action);
    const direction = decideDirection(narrativeState, action, history);

    // ---- 记忆检索（L3）----
    const player = findPlayer(state);
    const query: RetrievalQuery = {
      worldId: state.worldId,
      timelineId: state.timelineId,
      entityIds: [
        ...(player ? [player.id] : []),
        ...[...state.characters.values()].filter((c) => c.locationId === player?.locationId).map((c) => c.id),
      ],
      keywords: [action.type, ...Object.values(action.parameters).map((v) => String(v))],
      questIds: [...state.quests.values()].filter((q) => q.status === "active").map((q) => q.id),
      locationIds: player ? [player.locationId] : [],
      currentSeq: state.lastEventSeq,
      topK: state.world.memoryConfig.retrievalTopK,
    };
    const retrieval = memoryService.index.size > 0 ? memoryService.search(query) : null;

    // ---- 上下文组装（预算 + 降级 + 导演指令）----
    const baseContext = assembleContext({
      state,
      action,
      fixedPrefixMessage: buildStablePrefixMessage(state),
      stateSceneText: [buildStateSceneText(state), styleDirectives(state.world.narrativeConfig), direction.directive, request.promptAddendum]
        .filter((part): part is string => !!part && part.trim().length > 0)
        .join("\n\n"),
      recentText: "",
      retrieval,
      maxContextTokens: state.world.memoryConfig.contextBudget.maxContextTokens,
      ratios: state.world.memoryConfig.contextBudget,
    });

    // 本地上下文缓存（键含全部依赖；命中则跳过重复组装）
    const cacheKey = contextCacheKey({
      worldId: state.worldId,
      timelineId: state.timelineId,
      stateVersion: state.lastEventSeq,
      locationId: player?.locationId ?? "",
      questIds: query.questIds,
      characterIds: query.entityIds,
      rulesetVersion: state.rulesetVersion,
      memoryIndexVersion: memoryService.index.Version,
      promptVersion: PROMPT_VERSION,
      // 导演指令与插件补充提示词都会进入 messages：不进键会在同 seq 下复用错误上下文（P2-9）
      directorDirective: direction.directive,
      promptAddendum: request.promptAddendum ?? "",
      actionType: action.type,
    });
    const cachedMessages = contextCache.get(cacheKey);
    if (cachedMessages) {
      baseContext.messages = cachedMessages;
    } else {
      contextCache.set(cacheKey, baseContext.messages);
    }

    const adapter = createAdapter(config);
    const startedAt = Date.now();
    /** 流式分支只用于首次尝试（P2-10）：旧实现用 `raw === ""` 判定，而 `raw` 只在循环结束后赋值，
     *  导致质量重试再次进流式分支、onDelta 收到两次尝试的拼接文本 */
    let streamedOnce = false;
    let usage: TokenUsage | undefined;
    let retryCount = 0;
    let qualityRetries = 0;

    const callModel = async (messages: PromptMessage[]): Promise<string> => {
      const baseRequest = {
        model: config.modelName,
        messages,
        temperature: config.temperature,
        topP: config.topP,
        maxTokens: config.maxOutputTokens,
        jsonMode: config.jsonMode,
        stream: false,
        extraParams: config.extraParams,
        // P3：统一走 cacheParamsFor（支持前缀缓存才透传；此前直接读 cacheParams，绕过 supportsCaching 门禁）
        cacheParams: cacheParamsFor(config.cacheConfig),
        apiKey: resolveApiKey(config),
        baseUrl: config.apiBaseUrl,
        timeoutMs: config.requestTimeoutMs,
        customHeaders: config.customHeaders,
      };
      if (config.streaming && adapter.chatStream && onDelta && !streamedOnce) {
        // 流式（仅首次尝试）
        streamedOnce = true;
        // 流式分支不做网络重试：显式记录 retryCount = 0（日志口径统一，P2-10）
        retryCount = 0;
        const controller = new AbortController();
        const onAbort = (): void => controller.abort(signal?.reason);
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          let text = "";
          for await (const chunk of adapter.chatStream({ ...baseRequest, stream: true }, controller.signal)) {
            if (chunk.delta) {
              text += chunk.delta;
              onDelta(chunk.delta);
            }
            if (chunk.usage) usage = chunk.usage;
            if (chunk.done) break;
          }
          if (!text) throw new AiServiceError("empty_response", errorMessage("empty_response"), undefined, true);
          return text;
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      }
      const result = await managedChat(adapter, baseRequest, signal, { maxRetries: 2 });
      usage = result.usage;
      retryCount = result.retryCount;
      return result.content;
    };

    // ---- 质量重试循环（只重跑草稿）----
    const retryManager = new QualityRetryManager(request.retryPolicy);
    let repetition: RepetitionReport = { overall: 0, findings: [], needsRetry: false };
    let quality: QualityScore = {
      overall: 0, relevance: 0, consistency: 0, novelty: 0, newInfo: 0,
      progression: 0, characterVoice: 0, repetitionPenalty: 0, styleMatch: 0,
    };
    const { final: finalAttempt, degrade } = await retryManager.run(async (feedback) => {
      const messages = feedback
        ? [...baseContext.messages, { role: "user" as const, content: feedback }]
        : baseContext.messages;
      const text = await callModel(messages);
      const response = parseStoryResponse(text);
      const currentSample: NarrativeSample = {
        turnId: action.turnId,
        narration: response.narration,
        eventTypes: [action.type],
      };
      const rep = detectRepetition(currentSample, history);
      const conflictReport = checkConflicts(response, state);
      const q = scoreNarrative({
        narration: response.narration,
        action: { type: action.type, parameters: action.parameters },
        conflictCount: conflictReport.conflicts.length,
        repetition: rep,
        producedNewEvents: response.proposedEvents.length,
        progressedGoals: response.proposedEvents.some((e) =>
          ["QUEST_STAGE_CHANGED", "QUEST_COMPLETED", "DAMAGE_APPLIED", "RELATION_CHANGED"].includes(e.type),
        ),
        distinctSpeakers: new Set(response.dialogue?.map((d) => d.characterId) ?? []).size,
        lengthMatch: response.narration.length > 50,
        dialogueRatio: response.dialogue?.length ?? 0,
        configuredDialogueRatio: state.world.narrativeConfig.dialogueRatio * 3,
      });
      return { response, quality: q, repetition: rep };
    });
    qualityRetries = finalAttempt.attempt - 1;
    repetition = finalAttempt.repetition;
    quality = finalAttempt.quality;

    // ---- 降级（如需要）----
    const finalResponse = applyDegrade(finalAttempt.result.response, degrade);

    // ---- 校验与冲突 ----
    const validated = validateProposals(finalResponse, state);
    const conflicts = checkConflicts(finalResponse, state);

    // ---- 统计与日志 ----
    if (usage) providerCacheTracker.record(usage);
    const cost = usage ? estimateCost(usage, config.modelProfile) : { currency: config.modelProfile.currency, known: false };

    const log = await this.writeLog({
      worldId: state.worldId,
      timelineId: state.timelineId,
      turnId: action.turnId,
      providerId: config.providerName,
      modelName: config.modelName,
      promptVersion: PROMPT_VERSION,
      usage: usage ?? {},
      durationMs: Date.now() - startedAt,
      status: "success",
      retryCount,
      estimatedCost: cost,
      qualityScore: quality,
    });

    return {
      raw: finalResponse.narration,
      response: finalResponse,
      validated,
      conflicts,
      repetition,
      quality,
      qualityRetries,
      degrade,
      log,
      context: baseContext,
      direction: { mode: direction.mode, directive: direction.directive, reason: direction.reason },
    };
  }

  private async writeLog(entry: Omit<RequestLog, "id" | "requestId" | "createdAt">): Promise<RequestLog> {
    const log: RequestLog = {
      ...entry,
      id: `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      requestId: `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    try {
      await requestLogsRepository.put(log);
    } catch {
      console.warn("[lappland] 请求日志写入失败");
    }
    return log;
  }
}

export const aiService = new AiService();
