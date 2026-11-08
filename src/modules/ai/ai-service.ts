/** Runtime agents share budgets and tools; only the deterministic engine can commit. */
import type { AiConfig, AIStoryResponse, AiActionChoice, DialogueLine, GameAction, GameEvent, ProposedEvent, QualityScore, RequestLog, ContextCorrectionIssue, MemoryPromptCorrection, WorldValidationFinding, ChatMessage, DialogueResponse, ProposalOrigin } from "@/types";
import { AiServiceError } from "@/types/ai";
import type { GameState } from "@/modules/engine/game-state";
import { cloneGameState } from "@/modules/engine/game-state";
import { createAdapter } from "./providers/adapter-registry";
import { runAgent, AgentBudget, resetAgentCapabilitiesForTests } from "./agent-runtime";
import { runtimePrefix, AGENT_PROMPT_VERSION, type RuntimeAgentRole } from "./agent-prompts";
import { compactScene, createWorldTools, previewAgentEvents } from "./agent-tools";
import { parseDialogueResponse, parseInteractionResponse, parseNarrationResponse, sanitizeActionChoices, sanitizeFavorDelta, type ValidatedProposal } from "./output-validator";
import { checkConflicts, type ConflictReport } from "@/modules/memory/conflict-checker";
import { detectRepetition, type NarrativeSample, type RepetitionReport } from "@/modules/narrative/repetition-detector";
import { scoreNarrative } from "@/modules/narrative/quality-scorer";
import { verifyNarration, cleanNarration, type NarrationIssue } from "@/modules/narrative/narration-guard";
import { cleanDialogueLines, verifyDialogueLines } from "@/modules/narrative/dialogue-guard";
import { buildDialogueFeedback, buildNarrationFeedback } from "@/modules/narrative/quality-feedback";
import { narrationLengthTarget } from "./prompts/shared";
import { computeNarrativeState, decideDirection } from "@/modules/narrative/narrative-director";
import { findPlayer } from "@/modules/engine/state-utils";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";
import { memoryService } from "@/modules/memory/memory-service";
import { filterCorrectionsForTimeline } from "@/modules/memory/error-correction-service";
import { buildSummaryLayer, SUMMARY_LAYER_SHARE, estimateTokens, type AssembledContext } from "./context-builder";
import { decideDegradeDecision, applyDegrade, type DegradeDecision } from "@/modules/narrative/retry-manager";
import { decideNpcActions } from "./npc-agency";
import { validateCurrentTurnWithAgent } from "./world-validation-agent";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { enforceRequestLogStorageLimit } from "./request-log";
import { toAiError } from "./error-classifier";
import { dialogueLimitsForConfig } from "./ai-config-resolver";

export interface GenerateRequest {
  state: GameState;
  events?: GameEvent[];
  allowProposals?: boolean;
  transformNarration?: (text: string) => Promise<string>;
  budget?: AgentBudget;
  prepareProposals?: (events: ProposedEvent[]) => { id: string; baseSeq: number; state: GameState; events: GameEvent[] };
  discardPreparedProposals?: (id: string) => void;
  action: GameAction;
  config: AiConfig;
  signal?: AbortSignal;
  /** 流式增量回调（仅旁白通道首次尝试；内容是纯旁白文本，不是原始 JSON） */
  onDelta?: (delta: string) => void;
  /** 对白通道通过本地校验后立即回传，不必等待旁白重试结束。 */
  onDialogueReady?: (result: { lines: DialogueLine[]; suggestedChoices: NonNullable<AIStoryResponse["suggestedChoices"]> }) => void;
  /** 近期叙事样本（重复检测/停滞判定的历史窗口） */
  narrativeHistory?: NarrativeSample[];
  /** 本轮已提交的事件类型（停滞检测用；缺省时退回 action.type） */
  eventTypes?: string[];
  /** 每个 NPC 最近说过的台词（对白通道用于避免口头禅复读） */
  recentNpcLines?: Record<string, string[]>;
  /** Quality feedback permits one targeted repair; all requests share the Agent budget. */
  retryPolicy?: { maxRetries: number; acceptThreshold: number };
  /** 插件叙事钩子（before_generate）追加的提示词文本；只进旁白通道并参与缓存键 */
  promptAddendum?: string;
  /** Prompt feedback for the single repair pass after a hard world conflict. */
  worldValidationFeedback?: string;
  promptCorrections?: MemoryPromptCorrection[];
  contextCorrections?: ContextCorrectionIssue[];
  onValidationRetry?: () => void;
}

export interface GenerateResult {
  raw: string;
  response: AIStoryResponse;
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
  /** Legacy values remain in the contract for historical consumers; new results use agent. */
  narrativeMode: "agent" | "split" | "combined";
  expectedSeq?: number;
  preparedId?: string;
  /** 对白通道是否失败并需要本地兜底 */
  dialogueFallback: boolean;
  /** 被本地复核剔除的台词（供 toast/调试） */
  dialogueRejected: Array<{ line: DialogueLine; reason: string }>;
  /** 对白失败的分类（脱敏），无失败时为空 */
  dialogueErrorType?: string;
  /** 旁白复核问题（软问题已用于重试反馈） */
  narrationIssues: NarrationIssue[];
  /** 本次产生的全部请求日志（旁白 + 对白） */
  logs: RequestLog[];
  /** Findings from the independent current-turn fact verifier. */
  worldValidationFindings?: WorldValidationFinding[];
  /** True when the single verifier-guided repair still left a hard conflict. */
  unresolvedWorldConflict?: boolean;
  /** Verifier error; required verification failure discards the draft. */
  worldValidationError?: string;
}

export function resetAiSessionStateForTests(): void { resetAgentCapabilitiesForTests(); }

/**
 * C7：这些玩家动作类型本身不触发交互规划（interaction 通道）——
 * 除非同时满足「首次抵达新地点」或动作携带 intent/message 文本。
 * 抽为显式常量集合，取代 needsPlanning 判定里散落的内联数组白名单。
 */
const NO_PLANNING_ACTION_TYPES: ReadonlySet<string> = new Set(["move", "rest", "wait", "attack", "defend", "use_item", "retreat"]);

async function updateLog(log: RequestLog | undefined, detail: string, errorType?: string): Promise<void> {
  if (!log) return;
  if (log.diagnostics) log.diagnostics.localParse = detail;
  if (errorType) { log.status = "error"; log.errorType = errorType; }
  try { await requestLogsRepository.put(log); await enforceRequestLogStorageLimit(); } catch { /* diagnostics must not prevent gameplay */ }
}

/** Allocate IDs locally and rewrite only exact ID references in the same event batch. */
export function materializeAgentIds(events: AIStoryResponse["proposedEvents"], state: GameState, reservations: Map<string, string>): AIStoryResponse["proposedEvents"] {
  const replacements = new Map<string, string>();
  const reserved = new Set(reservations.values());
  const cloned = structuredClone(events);
  for (const event of cloned) {
    const field = event.type === "NPC_ADDED" ? "newNpcId" : event.type === "LOCATION_ADDED" ? "newLocationId" : event.type === "ITEM_ADDED" ? "itemId" : undefined;
    if (field) {
      const old = String(event.payload[field] ?? "");
      if (!old || state.characters.has(old) || state.world.locations.some(l => l.id === old) || state.world.items.some(i => i.id === old)) continue;
      if (!reserved.has(old) && !replacements.has(old)) replacements.set(old, `agent-${crypto.randomUUID()}`);
    }
    if (event.type === "ITEM_ACQUIRED") {
      const old = String(event.payload.instanceId ?? "");
      if (!old) event.payload.instanceId = `agent-${crypto.randomUUID()}`;
      else if (!reserved.has(old) && !state.itemInstances.has(old) && !replacements.has(old)) replacements.set(old, `agent-${crypto.randomUUID()}`);
    }
  }
  const rewrite = (value: unknown): unknown => typeof value === "string" ? replacements.get(value) ?? value
    : Array.isArray(value) ? value.map(rewrite) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([key, val]) => [key, rewrite(val)])) : value;
  return rewrite(cloned) as AIStoryResponse["proposedEvents"];
}

interface StageRepair {
  repaired: boolean;
  feedback: string;
  roles: RuntimeAgentRole[];
  npc?: ValidatedProposal | null;
  dialogue?: DialogueResponse;
}
export class AiService {
  async generate(request: GenerateRequest): Promise<GenerateResult> { return this.generateTurn(request); }

  private async generateTurn(request: GenerateRequest, repair?: StageRepair): Promise<GenerateResult> {
    const { config, action } = request;
    const base = cloneGameState(request.state);
    const budget = request.budget ?? new AgentBudget(config.agentConfig, config.maxOutputTokens);
    const reservations = new Map<string, string>();
    const scope = { worldId: base.worldId, timelineId: base.timelineId, turnId: action.turnId };
    const history = request.narrativeHistory ?? [];
    const preset = resolveMemoryPreset(base.world.memoryConfig, config.modelProfile.contextWindow);
    const direction = decideDirection(computeNarrativeState(base, history, action), action, history);
    const scopedCorrections = filterCorrectionsForTimeline(request.promptCorrections, base.timelineId);
    const rawCorrections = [
      ...scopedCorrections.filter(c => c.scope === "game").map(c => c.instruction),
      ...(request.contextCorrections ?? []).filter(c => c.scope === "game").map(c => c.summary),
      request.promptAddendum,
    ].filter(Boolean) as string[];
    // 纠错规则预算熔断：总字符数限制在 1500 字符以内（约 800 tokens），防止长局累积导致提示词膨胀
    const MAX_CORRECTIONS_CHARS = 1500;
    const corrections: string[] = [];
    let currentCorrectionChars = 0;
    for (const c of rawCorrections) {
      if (currentCorrectionChars + c.length > MAX_CORRECTIONS_CHARS && corrections.length > 0) break;
      corrections.push(c);
      currentCorrectionChars += c.length;
    }
    const adapter = createAdapter(config);
    let preparedId: string | undefined;
    let current = base;
    const npc = repair?.npc !== undefined ? repair.npc : request.prepareProposals ? await decideNpcActions({ state: base, config, turnId: action.turnId,
      events: request.events ?? [], signal: request.signal, budget, feedback: repair?.roles.includes("npcAgency") ? repair.feedback : undefined }) : null;
    const npcAuto = npc?.decisions.filter(d => d.decision.allowed).map(d => d.event) ?? [];
    // NPC outcomes remain provisional until the whole turn is ready.
    if (npcAuto.length) current = previewAgentEvents({ narration: "", proposedEvents: npcAuto }, base).state;
    const task = async <T>(role: RuntimeAgentRole, state: GameState, data: unknown, parse: (raw: string) => T, maxTokens?: number, stream = false, agentCharacterId?: string, reserveRequests?: number): Promise<T> => {
      // C7：场景只计算一次、messages 只构造一次（此前先构造一份占位内容再整体覆写 messages[1]，
      // 导致 compactScene 与 JSON.stringify 各执行两遍）。action 始终作为数据下发。
      const scene = compactScene(state);
      const dialogueLocation = state.world.locations.find(location => location.id === scene.player?.locationId);
      const visibleScene = role === "dialogue" ? { worldTime: scene.worldTime, player: scene.player && { id: scene.player.id, name: scene.player.name, locationId: scene.player.locationId },
        location: dialogueLocation ? { id: dialogueLocation.id, name: dialogueLocation.name, description: dialogueLocation.description, type: dialogueLocation.type, privateScene: !!dialogueLocation.privateScene } : undefined,
        presentCharacters: scene.presentCharacters } : scene;
      const repairFeedback = repair?.roles.includes(role)
        ? role === "dialogue" ? "此前对白与权威事实有冲突，请仅依据当前角色可见证据重新回答。" : repair.feedback
        : undefined;
      let messages: ChatMessage[] = [await runtimePrefix(state, role), { role: "user", content: JSON.stringify({ scene: visibleScene, action: { type: action.type, actorId: action.actorId, targetIds: action.targetIds, parameters: action.parameters }, data, corrections: role === "dialogue" ? [] : corrections, repairFeedback }) }];
      const characterIds = agentCharacterId ? [agentCharacterId] : [...state.characters.values()].filter(c => c.kind === "npc" && c.alive && c.locationId === findPlayer(state)?.locationId).map(c => c.id);
      const tools = createWorldTools({ state, role, characterIds, config, budget, signal: request.signal, turnId: action.turnId, reservedIds: reservations,
        preview: request.prepareProposals && role === "interaction" ? events => {
          const prepared = request.prepareProposals!([...npcAuto, ...events]);
          request.discardPreparedProposals?.(prepared.id);
          return prepared.state;
        } : undefined });
      for (let attempt = 0; ; attempt++) {
        const result = await runAgent({ adapter, config, task: role, scope, messages, tools, budget,
          signal: request.signal, promptVersion: `${AGENT_PROMPT_VERSION}/${role}`, maxTokens, agentKey: agentCharacterId, reserveRequests,
          onDelta: stream && attempt === 0 ? request.onDelta : undefined });
        const log = result.logs.at(-1);
        try {
          const value = parse(result.content);
          await updateLog(log, "JSON 与 Schema 通过；本地复核完成");
          return value;
        } catch (error) {
          const type = error instanceof AiServiceError ? error.type : "schema_violation";
          await updateLog(log, `JSON / Schema / 本地复核失败：${(error as Error).message}`, type);
          if (attempt >= 1 || type === "aborted" || type === "agent_budget") throw error;
          messages = [...result.messages, { role: "assistant", content: result.content },
            { role: "user", content: `仅修正本阶段草稿。${(error as Error).message}。保留工具证据，继续输出正确 JSON。` }];
        }
      }
    };
    try {
      let dialogue: DialogueLine[] = [];
      let dialoguePlan: DialogueResponse | undefined;
      let favor: AIStoryResponse["favorDelta"];
      let choices: AiActionChoice[] = [];
      let dialogueFallback = false;
      let dialogueErrorType: string | undefined;
      let dialogueRejected: GenerateResult["dialogueRejected"] = [];
      const firstArrival = action.type === "move" && (current.locationRuntime.get(findPlayer(current)?.locationId ?? "")?.visitedCount ?? 0) <= 1;
      const hasTravelEncounter = (request.events ?? []).some((e) => e.type === "TRAVEL_ENCOUNTER_TRIGGERED");
      const needsPlanning = request.allowProposals !== false && (firstArrival || hasTravelEncounter || action.type === "talk" || typeof action.parameters.intent === "string" || typeof action.parameters.message === "string" || !NO_PLANNING_ACTION_TYPES.has(action.type));
      const present = [...current.characters.values()].filter(c => c.kind === "npc" && c.alive && c.locationId === findPlayer(current)?.locationId);
      if (present.length) {
        try {
          const limits = dialogueLimitsForConfig(config);
          const targets = present.filter(c => action.targetIds.includes(c.id));
          const density = current.world.narrativeConfig.dialogueRatio;
          const count = targets.length ? Math.min(limits.maxSpeakers, targets.length)
            : Math.min(limits.maxSpeakers, density <= 0.2 ? 1 : density >= 0.6 ? limits.maxSpeakers : 2);
          const selected = (targets.length ? targets : present).slice(0, count);
          const result: DialogueResponse = repair?.dialogue ?? { lines: [], favorDelta: [], suggestedChoices: [] };
          // Always reserve narration; reserve planning when needed, and validation
          // when the configured budget can accommodate all those stages.
          const dialogueReserve = needsPlanning ? Math.min(3, Math.max(2, budget.limits.maxRequests - 1)) : Math.min(2, Math.max(1, budget.limits.maxRequests - 1));
          if (!repair?.dialogue) for (const character of selected) {
            // A larger speaker limit must not consume the requests needed to finish the turn.
            if (budget.requests >= budget.limits.maxRequests - dialogueReserve) {
              dialogueErrorType = "agent_budget";
              dialogueFallback = result.lines.length === 0;
              if (dialogueFallback) { result.favorDelta = []; result.suggestedChoices = []; }
              break;
            }
            let part: DialogueResponse;
            try { part = await task("dialogue", current, {
              voices: [{ id: character.id, name: character.name, description: character.description, personality: character.personality,
                relationship: character.relationships[action.actorId], knowledge: character.knowledge,
                recentLines: request.recentNpcLines?.[character.id] ?? [] }],
              dialogueLimits: { maxSpeakers: 1, maxCharacters: limits.maxCharacters },
              conversation: history.filter(h => h.targetCharacterIds?.includes(character.id) || h.dialogue?.some(line => line.characterId === character.id)).slice(-preset.recentTurns)
                .map(h => ({ playerMessage: h.playerMessage, dialogue: h.dialogue?.filter(line => line.characterId === character.id) })),
            }, raw => {
              const parsed = parseDialogueResponse(raw);
              const checked = verifyDialogueLines({ lines: cleanDialogueLines(parsed.lines, limits.maxCharacters), state: current, narration: "", recentLines: request.recentNpcLines, maxLines: 1, maxCharacters: limits.maxCharacters });
              dialogueRejected.push(...checked.rejected);
              if (checked.rejected.length) throw new AiServiceError("schema_violation", buildDialogueFeedback(checked.rejected));
              if (checked.accepted.some(line => line.characterId !== character.id)) throw new AiServiceError("schema_violation", "只能生成当前角色的台词");
              return { ...parsed, lines: checked.accepted, favorDelta: parsed.favorDelta?.filter(f => f.characterId === character.id) };
            }, undefined, false, character.id, dialogueReserve); } catch (error) {
              const aiError = toAiError(error);
              if (request.signal?.aborted || aiError.type === "aborted") throw error;
              budget.check(request.signal);
              dialogueFallback = result.lines.length === 0; dialogueErrorType = aiError.type;
              if (dialogueFallback) { result.favorDelta = []; result.suggestedChoices = []; }
              break;
            }
            result.lines.push(...part.lines);
            result.favorDelta!.push(...(part.favorDelta ?? []));
            result.suggestedChoices!.push(...(part.suggestedChoices ?? []));
          }
          dialoguePlan = result;
          dialogue = result.lines; favor = sanitizeFavorDelta({ favorDelta: result.favorDelta }, current);
          choices = sanitizeActionChoices(result.suggestedChoices, current);
          request.onDialogueReady?.({ lines: dialogue, suggestedChoices: choices });
        } catch (error) {
          const aiError = toAiError(error);
          if (request.signal?.aborted || aiError.type === "aborted" || aiError.type === "agent_budget") throw error;
          dialogueFallback = true; dialogueErrorType = aiError.type;
        }
      }
      budget.check(request.signal);
      let proposed: AIStoryResponse["proposedEvents"] = [];
      if (needsPlanning) {
        const planned = await task("interaction", current, { dialogue, committedEvents: request.events ?? [],
          recentHistory: history.slice(-preset.recentTurns).map(h => ({ turnId: h.turnId, narration: h.narration.slice(0, 450), dialogue: h.dialogue })) }, parseInteractionResponse, undefined, false, undefined, budget.limits.maxRequests <= 3 ? 1 : 2);
        proposed = planned.proposedEvents;
        choices = sanitizeActionChoices([...choices, ...(planned.suggestedChoices ?? [])], current);
      }
      const favEvents: AIStoryResponse["proposedEvents"] = (favor ?? []).map(f => ({ type: "FAVORABILITY_CHANGED", actorId: f.characterId, targetIds: [action.actorId],
        payload: { subjectId: f.characterId, targetId: action.actorId, delta: f.delta, reason: f.reason ?? "本轮交谈" }, reason: f.reason ?? "本轮交谈", importance: "B" as const }));
      const npcStoryEvents = (npcAuto as ProposedEvent[]).map(e => ({ ...e, reason: e.reason ?? "NPC 自主行动" }));
      const proposalOrigins: ProposalOrigin[] = request.allowProposals === false ? [] : [
        ...npcStoryEvents.map(() => "npcAgency" as const), ...proposed.map(() => "interaction" as const), ...favEvents.map(() => "dialogue" as const),
      ];
      const allEvents = request.allowProposals === false ? [] : materializeAgentIds([...npcStoryEvents, ...proposed, ...favEvents], base, reservations);
      const preview = previewAgentEvents({ narration: "", proposedEvents: allEvents }, base);
      const validated = preview.validated;
      const npcPending = npc?.decisions.filter(d => d.decision.tier === "confirm") ?? [];
      validated.decisions.push(...npcPending);
      current = preview.state;
      if (validated.proposedEvents.length && request.prepareProposals) {
        const prepared = request.prepareProposals(validated.proposedEvents);
        preparedId = prepared.id; current = prepared.state;
      }
      // #23 接线：远期历史摘要层
      const summaryTokenBudget = Math.floor(
        (config.modelProfile.contextWindow ?? 32000) *
        (current.world.memoryConfig.contextBudget.memoryRatio || 0.3) *
        SUMMARY_LAYER_SHARE
      );
      const toSeq = Math.max(0, current.lastEventSeq - preset.recentTurns);
      const summaries = toSeq > 0 ? await memoryService.getSummariesInRange(current.timelineId, 0, toSeq) : [];
      const summaryLayer = buildSummaryLayer(summaries, summaryTokenBudget);

      // #23 接线：NPC 行为样本（支持 npc_behavior_repeat 检测）
      const currentNpcActions: string[] = [
        ...dialogue.filter(l => l.text.length >= 6).map(l => l.text),
        ...(npcAuto as ProposedEvent[]).map(e => `${e.actorId ?? "npc"}:${e.type}`),
      ];

      const target = narrationLengthTarget(current);
      let narrationIssues: NarrationIssue[] = [];
      let repetition!: RepetitionReport;
      let quality!: QualityScore;
      let conflicts!: ConflictReport;
      let qualityRetries = 0;
      const narrativeData = {
        dialogue,
        accepted: validated.proposedEvents,
        pending: validated.decisions.filter(d => d.decision.tier === "confirm").map(d => d.event),
        rejected: validated.rejected.map(r => ({ type: r.event.type, reason: r.reason })),
        committedEvents: request.events ?? [],
        recentHistory: history.slice(-preset.recentTurns).map(h => h.narration.slice(0, 450)),
        earlierSummaries: summaryLayer.text || undefined,
        direction: direction.directive,
        targetLength: target,
      };
      const assess = (raw: string) => {
        const parsed = parseNarrationResponse(raw);
        // A narrator cannot smuggle changes into the settlement plan.
        if (parsed.proposedEvents.length) throw new AiServiceError("schema_violation", "旁白不允许提出事件，请把 proposedEvents 设为空数组");
        // 先对原始文本复核自主权等违规项，再执行套话清洗，避免套话清洗切断句式破坏违规特征
        narrationIssues = verifyNarration({
          narration: parsed.narration,
          dialogueCount: dialogue.length,
          proposedEventCount: validated.proposedEvents.length,
          targetLength: target,
          history: history.map(h => h.narration),
        }).issues;
        parsed.narration = cleanNarration(parsed.narration);
        repetition = detectRepetition({
          turnId: action.turnId,
          narration: parsed.narration,
          eventTypes: request.eventTypes ?? [action.type],
          npcActions: currentNpcActions,
          dialogue,
        }, history);
        // #23 接线：用真实 proposedEvents 调用 checkConflicts 并置于质量评分之前
        conflicts = checkConflicts({
          narration: parsed.narration,
          dialogue,
          proposedEvents: validated.proposedEvents,
          suggestedChoices: choices,
        }, current);
        quality = scoreNarrative({
          narration: parsed.narration,
          action,
          conflictCount: conflicts.conflicts.length,
          repetition,
          producedNewEvents: validated.proposedEvents.length,
          progressedGoals: validated.proposedEvents.some(e => e.type.startsWith("QUEST_")),
          distinctSpeakers: new Set(dialogue.map(l => l.characterId)).size,
          targetLength: target,
          hasDialogueChannel: true,
          dialogueLineCount: dialogue.length,
          configuredDialogueRatio: current.world.narrativeConfig.dialogueRatio,
        });
        for (const d of dialogue) {
          const line = d.text?.trim() ?? "";
          if (line.length >= 6 && parsed.narration.includes(line)) {
            narrationIssues.push({
              code: "quoted_speech",
              detail: `旁白复述了 NPC 台词：「${line.slice(0, 12)}…」`,
              severity: "soft",
            });
            break;
          }
        }
        const feedback = buildNarrationFeedback({ repetition, quality, issues: narrationIssues });
        if (qualityRetries === 0 && request.retryPolicy?.maxRetries !== 0 && feedback.trim() &&
          (narrationIssues.some(i => i.severity === "hard") || repetition.needsRetry || (request.retryPolicy?.acceptThreshold !== undefined && quality.overall < request.retryPolicy.acceptThreshold))) {
          qualityRetries++; throw new AiServiceError("schema_violation", feedback);
        }
        return { narration: parsed.narration, proposedEvents: [], continuityNotes: parsed.continuityNotes, unresolvedQuestions: parsed.unresolvedQuestions };
      };
      let narration = await task("narration", current, narrativeData, assess, undefined, true);
      const beforeTransform = narration.narration;
      if (request.transformNarration) {
        narration.narration = cleanNarration(await request.transformNarration(narration.narration));
        narrationIssues = verifyNarration({
          narration: narration.narration,
          dialogueCount: dialogue.length,
          proposedEventCount: validated.proposedEvents.length,
          targetLength: target,
          history: history.map(h => h.narration),
        }).issues;
        conflicts = checkConflicts({
          narration: narration.narration,
          dialogue,
          proposedEvents: validated.proposedEvents,
          suggestedChoices: choices,
        }, current);
      }
      let response: AIStoryResponse = { ...narration, dialogue, proposedEvents: allEvents, suggestedChoices: choices };
      const findings: WorldValidationFinding[] = [];
      let worldValidationError: string | undefined;
      let unresolvedWorldConflict = false;
      const needsValidation = repair?.repaired === true || beforeTransform !== narration.narration || allEvents.length > 0 || npcPending.length > 0 || (response.continuityNotes?.length ?? 0) > 0 || validated.rejected.length > 0 ||
        /曾经|上次|此前|当年|记得|历史|死去|死亡|复活/.test(`${response.narration} ${dialogue.map(l => l.text).join(" ")}`);
      if (needsValidation) {
        const check = await validateCurrentTurnWithAgent({ state: current, action, response, config, signal: request.signal, budget, proposalOrigins });
        findings.push(...check.findings); worldValidationError = check.error;
        if (check.error) {
          if (request.signal?.aborted) {
            throw new AiServiceError("aborted", "世界事实校验被取消");
          }
          if (budget && budget.remainingTokens() <= 0) {
            throw new AiServiceError("agent_budget", "预算耗尽，世界事实校验未完成");
          }
          console.warn("世界事实校验降级放行：", check.error);
        }
        const hard = check.findings.filter(f => f.severity === "hard");
        if (hard.length) {
          // Repairs to prose must never silently change the already prepared event batch.
          if (hard.some(f => f.target !== "narration")) {
            if (repair?.repaired) unresolvedWorldConflict = true;
            else {
              if (preparedId) { request.discardPreparedProposals?.(preparedId); preparedId = undefined; }
              request.onValidationRetry?.();
              const roles = new Set<RuntimeAgentRole>();
              for (const finding of hard) {
                if (finding.target === "dialogue" || finding.target === "narration") { roles.add(finding.target); continue; }
                const origin = finding.proposalIndex === undefined ? undefined : proposalOrigins[finding.proposalIndex];
                if (origin) roles.add(origin);
                else {
                  // Legacy/turn-level findings without an index must reach every candidate owner.
                  proposalOrigins.forEach(owner => roles.add(owner));
                  if (npcPending.length) roles.add("npcAgency");
                  if (!roles.size) roles.add(needsPlanning ? "interaction" : "narration");
                }
              }
              const next = await this.generateTurn({ ...request, budget }, {
                repaired: true, feedback: `独立世界事实校验发现硬冲突：${JSON.stringify(hard)}`, roles: [...roles],
                npc: roles.has("npcAgency") ? undefined : npc,
                dialogue: roles.has("npcAgency") || roles.has("dialogue") ? undefined : dialoguePlan,
              });
              return { ...next, worldValidationFindings: [...findings, ...(next.worldValidationFindings ?? [])] };
            }
          }
          else {
            request.onValidationRetry?.();
            narration = await task("narration", current, { ...narrativeData,
              feedback: `独立世界事实校验发现硬冲突：${JSON.stringify(hard)}` }, assess);
            response = { ...response, narration: narration.narration, continuityNotes: narration.continuityNotes, unresolvedQuestions: narration.unresolvedQuestions };
            const recheck = await validateCurrentTurnWithAgent({ state: current, action, response, config, signal: request.signal, budget, proposalOrigins });
            findings.push(...recheck.findings); worldValidationError = recheck.error;
            unresolvedWorldConflict = !!recheck.error || recheck.findings.some(f => f.severity === "hard");
          }
        }
      }
      budget.check(request.signal);
      if (!conflicts) {
        conflicts = checkConflicts({ ...response, proposedEvents: validated.proposedEvents }, current);
      }
      // C7：去掉非空断言，显式守卫——旁白通道必然产生日志，缺失即内部不一致，明确报错而非让 undefined 冒充 RequestLog。
      const log = [...budget.logs].reverse().find(l => l.channel === "narration");
      if (!log) throw new AiServiceError("unknown", "内部错误：未找到旁白请求日志");
      if (log.diagnostics) {
        log.diagnostics.narrativeConflicts = conflicts.conflicts.map(c => ({ turnId: action.turnId, ...c }));
        log.diagnostics.worldValidationFindings = findings;
        await updateLog(log, "JSON 与 Schema 通过；规则预演与叙事复核完成");
      }
      const degrade = decideDegradeDecision({
        accepted: !narrationIssues.some(i => i.severity === "hard") && !repetition?.needsRetry && (request.retryPolicy?.acceptThreshold === undefined || (quality?.overall ?? 1) >= request.retryPolicy.acceptThreshold),
        repetition: repetition ?? { overall: 0 },
        hardIssue: narrationIssues.some(i => i.severity === "hard"),
      });
      if (degrade.degraded) {
        response = applyDegrade(response, degrade);
      }
      const actualMessages = log.diagnostics?.prompt ?? [];
      const context: AssembledContext = { messages: actualMessages, injectedMemories: [], report: {
        maxTokens: config.modelProfile.contextWindow ?? 32000, used: { fixedPrefix: actualMessages.filter(m => m.role === "system").reduce((n, m) => n + estimateTokens(m.content), 0),
          stateScene: actualMessages.filter(m => m.role === "user").reduce((n, m) => n + estimateTokens(m.content), 0),
          recent: actualMessages.filter(m => m.role === "assistant").reduce((n, m) => n + estimateTokens(m.content), 0),
          memories: actualMessages.filter(m => m.role === "tool").reduce((n, m) => n + estimateTokens(m.content), 0) },
        limits: { fixedPrefix: 0, stateScene: 0, recent: 0, memories: 0, outputReserve: config.maxOutputTokens }, overLimit: false, degradations: [], warnings: ["Agent 上下文按消息估算；工具结果计入 memories，不采用固定分段比例。"] } };
      if (unresolvedWorldConflict && preparedId) { request.discardPreparedProposals?.(preparedId); preparedId = undefined; }
      return { raw: response.narration, response, validated, conflicts, repetition, quality, qualityRetries, degrade, log, context,
        direction: { mode: direction.mode, directive: direction.directive, reason: direction.reason }, narrativeMode: "agent",
        dialogueFallback, dialogueRejected, dialogueErrorType, narrationIssues, logs: budget.logs,
        worldValidationFindings: findings, unresolvedWorldConflict, worldValidationError, expectedSeq: base.lastEventSeq, preparedId };
    } catch (error) {
      if (preparedId) request.discardPreparedProposals?.(preparedId);
      throw error;
    }
  }
}
export const aiService = new AiService();
