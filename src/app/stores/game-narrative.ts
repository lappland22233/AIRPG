/**
 * 叙事生成领域 Store / Composable:
 * 负责与 AI 叙事模型交互、本地叙事草稿降级、流式生成预览维护、叙事历史检索及重试中断控制。
 */

import { computed, ref, shallowRef, type Ref } from "vue";
import type {
  AiActionChoice,
  AiConfig,
  DialogueLine,
  GameAction,
  GameEvent,
  NarrativeEntry,
  TurnId,
  WorldDefinition,
} from "@/types";
import type { GameRuntime } from "@/modules/engine/turn-pipeline";
import type { ValidatedProposal } from "@/modules/ai/output-validator";
import { suggestionToAction } from "@/modules/ai/output-validator";
import { AgentBudget } from "@/modules/ai/agent-runtime";
import { aiService } from "@/modules/ai/ai-service";
import { errorMessage, toAiError } from "@/modules/ai/error-classifier";
import { resolveApiKey } from "@/modules/ai/secure-config";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";
import { clearTimelineContextCorrections, type RuntimeFailureIssue } from "@/modules/memory/error-correction-service";
import { buildLocalDialogue, buildNarrativeEntry } from "@/modules/narrative/local-narrator";
import { runNarrativeHooks } from "@/modules/narrative/narrative-hooks";
import type { NarrativeSample } from "@/modules/narrative/repetition-detector";
import { buildGreetings } from "@/modules/relations/greetings";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { uuid } from "@/db/uuid";
import { deepClone } from "@/db/clone";
import { useToast } from "@/app/composables/useToast";

interface NarrativeTurn {
  runtime: GameRuntime;
  turnId: TurnId;
  events: GameEvent[];
  action: Pick<GameAction, "type" | "parameters" | "targetIds"> | null;
  entry?: NarrativeEntry;
  stored?: boolean;
}

export interface GameNarrativeContext {
  world: Ref<WorldDefinition | null>;
  entries: Ref<NarrativeEntry[]>;
  revision: Ref<number>;
  submitting: Ref<boolean>;
  lastAction: Ref<{ type: string; parameters: Record<string, unknown>; targetIds: string[] } | null>;
  getRuntime: () => GameRuntime | null;
  getAiConfig: () => AiConfig | null;
  getSessionSignal: () => AbortSignal;
  refreshUsage: () => Promise<void>;
  correctRuntimeFailures: (
    turnId: string | undefined,
    issues: RuntimeFailureIssue[],
    budget?: AgentBudget,
    signal?: AbortSignal,
  ) => Promise<void>;
  landProposals: (
    turnId: TurnId,
    proposal: ValidatedProposal,
    failures: RuntimeFailureIssue[],
    options?: { preparedId?: string; expectedSeq?: number; signal?: AbortSignal },
  ) => Promise<GameEvent[]>;
  maybeCreateSummary: (turnId: string) => Promise<void>;
}

export function useGameNarrative(ctx: GameNarrativeContext) {
  const generating = ref(false);
  const generationPreview = ref<{ narration: string; dialogue: DialogueLine[]; suggestedChoices: AiActionChoice[] } | null>(null);
  const latestTurn = shallowRef<NarrativeTurn>();
  const canRetryNarration = computed(() => !!latestTurn.value);
  let activeController: AbortController | undefined;

  async function generateNarration(
    events: GameEvent[],
    turnId: string,
    options: { landProposals?: boolean } = {},
  ): Promise<NarrativeEntry> {
    const runtime = ctx.getRuntime();
    if (!runtime) throw new Error("游戏尚未就绪");
    const turn: NarrativeTurn = {
      runtime,
      turnId,
      events: [...events],
      action: ctx.lastAction.value && deepClone(ctx.lastAction.value),
    };
    latestTurn.value = turn;
    return runNarration(turn, options.landProposals !== false);
  }

  async function runNarration(turn: NarrativeTurn, landProposalsEnabled: boolean): Promise<NarrativeEntry> {
    const controller = new AbortController();
    activeController = controller;
    const current = () => activeController === controller && ctx.getRuntime() === turn.runtime;
    const requireCurrent = () => {
      if (!current()) throw new DOMException("游戏会话已切换", "AbortError");
    };
    const preparedIds = new Set<string>();
    try {
      return await buildNarration(turn, landProposalsEnabled, controller.signal, current, requireCurrent, preparedIds);
    } finally {
      for (const id of preparedIds) turn.runtime.discardPreparedProposals(id);
      if (current()) {
        activeController = undefined;
        generating.value = false;
        generationPreview.value = null;
      }
    }
  }

  async function buildNarration(
    turn: NarrativeTurn,
    landProposalsEnabled: boolean,
    signal: AbortSignal,
    current: () => boolean,
    requireCurrent: () => void,
    preparedIds: Set<string>,
  ): Promise<NarrativeEntry> {
    const { runtime, turnId, events, action: actionSnapshot, entry: priorEntry } = turn;
    const state = runtime.getState();
    const writeSignal = ctx.getSessionSignal();
    let fence = runtime.committedFence;
    const aiConfig = ctx.getAiConfig();
    const playerId = runtime.getPlayer()?.id ?? "";
    const narrativeEvents = events;
    const [latestWorld, timelineMeta] = await Promise.all([
      worldsRepository.get(state.worldId),
      timelinesRepository.get(state.timelineId),
    ]);
    requireCurrent();
    if (latestWorld) {
      state.world.memoryConfig = latestWorld.memoryConfig;
      if (ctx.world.value?.id === latestWorld.id) ctx.world.value.memoryConfig = latestWorld.memoryConfig;
    }
    const memoryPreset = resolveMemoryPreset(state.world.memoryConfig, aiConfig?.modelProfile.contextWindow);
    const entry = buildNarrativeEntry(state.worldId, state.timelineId, turnId, narrativeEvents, state);
    if (priorEntry) {
      entry.id = priorEntry.id;
      entry.seq = priorEntry.seq;
      entry.eventIds = [...priorEntry.eventIds];
      entry.eventTypes = priorEntry.eventTypes && [...priorEntry.eventTypes];
      entry.createdAt = priorEntry.createdAt;
    }
    const runtimeFailures: RuntimeFailureIssue[] = [];
    let aiGenerationSucceeded = false;
    const playerText = actionSnapshot?.parameters.message ?? actionSnapshot?.parameters.intent;
    entry.playerMessage = typeof playerText === "string" && playerText.trim() ? playerText.trim().slice(0, 1000) : undefined;
    const targetCharacters = actionSnapshot?.targetIds.filter((id) => state.characters.get(id)?.kind === "npc") ?? [];
    entry.targetCharacterIds = targetCharacters.length ? [...targetCharacters] : undefined;
    /** 本地叙述器草稿：AI 叙事被冲突判为拒绝时回退到它（叙事不得与权威事实矛盾） */
    const localDraft = entry.narration;
    // AI 提议（AI 叙事成功后才落地；网络/解析失败 = 保留本地叙事、无提议可落地）
    let validated: ValidatedProposal | null = null;
    const generationBudget = aiConfig ? new AgentBudget(aiConfig.agentConfig, aiConfig.maxOutputTokens) : undefined;
    let preparedId: string | undefined;
    let expectedSeq: number | undefined;
    /** AI 旁白是否真正采用（失败/冲突/空转时保持 false，用于补本地对白） */
    let aiApplied = false;

    // 历史窗口按世界上下文档位保留，既用于叙事提示也用于连续性检测。
    const recentEntries = ctx.entries.value
      .filter((item) => !priorEntry || item.seq < priorEntry.seq)
      .slice(-memoryPreset.recentTurns);
    const narrativeHistory: NarrativeSample[] = recentEntries.map((item) => ({
      turnId: item.turnId,
      narration: item.narration,
      eventTypes: item.eventTypes ?? [],
      npcActions: (item.dialogue ?? []).filter((line) => line.text.length >= 6).map((line) => line.text),
      sceneTitle: item.sceneTitle,
      playerMessage: item.playerMessage,
      targetCharacterIds: item.targetCharacterIds,
      dialogue: item.dialogue.map((line) => ({ characterId: line.characterId, text: line.text })),
    }));

    // 每个 NPC 最近三条台词：让对白通道避免口头禅复读（只取长度 ≥6 的有效台词）
    const recentNpcLines: Record<string, string[]> = {};
    for (const item of recentEntries) {
      for (const line of item.dialogue ?? []) {
        if (line.text.length < 6) continue;
        (recentNpcLines[line.characterId] ??= []).push(line.text);
      }
    }
    for (const id of Object.keys(recentNpcLines)) recentNpcLines[id] = recentNpcLines[id].slice(-3);

    // 可选 AI 叙事（配置存在时覆盖本地草稿；失败则保留本地叙事）
    if (aiConfig && actionSnapshot && !signal.aborted) {
      try {
        generating.value = true;
        generationPreview.value = { narration: "", dialogue: [], suggestedChoices: [] };
        const action: GameAction = {
          id: uuid(),
          turnId,
          ...actionSnapshot,
          actorId: playerId,
          source: "player",
          createdAt: Date.now(),
          rulesetVersion: state.rulesetVersion,
        };
        // 插件叙事钩子（扩展点 narrativeHook）
        const hookPayload = {
          worldId: state.worldId,
          timelineId: state.timelineId,
          turnId,
          action: { type: action.type, actorId: action.actorId, parameters: action.parameters },
        };
        const beforeHook = await runNarrativeHooks("before_generate", hookPayload);
        requireCurrent();
        signal.throwIfAborted();
        if (beforeHook.failures) {
          for (const f of beforeHook.failures) {
            runtimeFailures.push({ scope: "game", channel: "narrative-hook", summary: `before_generate 钩子 ${f.hookId} 失败: ${f.reason}` });
          }
        }
        const result = await aiService.generate({
          state,
          action,
          config: aiConfig,
          signal,
          budget: generationBudget,
          events: narrativeEvents,
          allowProposals: landProposalsEnabled,
          prepareProposals: landProposalsEnabled
            ? (events) => {
                requireCurrent();
                signal.throwIfAborted();
                const prepared = runtime.prepareProposals({ actionId: `ai-prop-${turnId}`, turnId, events, expectedSeq: state.lastEventSeq });
                preparedIds.add(prepared.id);
                return prepared;
              }
            : undefined,
          discardPreparedProposals: (id) => runtime.discardPreparedProposals(id),
          transformNarration: async (text) => {
            requireCurrent();
            signal.throwIfAborted();
            const afterHook = await runNarrativeHooks("after_generate", { ...hookPayload, narrationDraft: text });
            requireCurrent();
            signal.throwIfAborted();
            if (afterHook.failures) {
              for (const f of afterHook.failures) {
                runtimeFailures.push({ scope: "game", channel: "narrative-hook", summary: `after_generate 钩子 ${f.hookId} 失败: ${f.reason}` });
              }
            }
            return afterHook.narration ?? text;
          },
          promptAddendum: beforeHook.promptAddendum,
          promptCorrections: latestWorld?.memoryConfig.promptCorrections ?? [],
          contextCorrections: timelineMeta?.contextCorrections ?? [],
          narrativeHistory,
          eventTypes: narrativeEvents.map((event) => event.type),
          recentNpcLines,
          onDelta: (delta) => {
            if (!current() || signal.aborted) return;
            if (generationPreview.value) generationPreview.value.narration += delta;
            ctx.revision.value += 1;
          },
          onDialogueReady: (partial) => {
            if (!current() || signal.aborted) return;
            if (generationPreview.value) {
              generationPreview.value.dialogue = partial.lines;
              generationPreview.value.suggestedChoices = partial.suggestedChoices;
            }
            ctx.revision.value += 1;
          },
          onValidationRetry: () => {
            if (!current() || signal.aborted) return;
            if (generationPreview.value) generationPreview.value = { narration: "", dialogue: [], suggestedChoices: [] };
            ctx.revision.value += 1;
          },
        });

        if (result.preparedId) preparedIds.add(result.preparedId);
        requireCurrent();
        signal.throwIfAborted();
        aiGenerationSucceeded = true;
        preparedId = result.preparedId;
        expectedSeq = result.expectedSeq;
        for (const log of result.logs.filter((item, index, logs) => (item.status === "error" || item.status === "timeout") && !logs.slice(index + 1).some((later) => later.channel === item.channel && later.status === "success"))) {
          runtimeFailures.push({ scope: "game", channel: log.channel ?? "generation", summary: `${log.errorType ?? log.status}：${log.errorMessageSanitized ?? "AI 请求失败"}` });
        }
        for (const conflict of result.conflicts.conflicts) {
          runtimeFailures.push({ scope: "game", channel: "local-consistency", summary: conflict.detail, evidence: conflict.kind });
        }
        for (const finding of result.worldValidationFindings ?? []) {
          if (finding.severity === "hard") {
            runtimeFailures.push({ scope: "game", channel: "world-validation", summary: finding.detail, evidence: finding.evidence });
          }
        }
        if (result.worldValidationError) {
          runtimeFailures.push({ scope: "game", channel: "world-validation", summary: result.worldValidationError });
        }
        for (const rejection of result.validated.rejected) {
          runtimeFailures.push({ scope: "game", channel: "event-validation", summary: rejection.reason });
        }
        for (const rejection of result.dialogueRejected) {
          runtimeFailures.push({ scope: "game", channel: "dialogue-validation", summary: rejection.reason });
        }
        for (const issue of result.narrationIssues.filter((item) => item.severity === "hard")) {
          runtimeFailures.push({ scope: "game", channel: "narration-validation", summary: issue.detail });
        }
        if (result.unresolvedWorldConflict) {
          runtimeFailures.push({ scope: "game", channel: "world-validation", summary: "一次定向重写后仍存在有权威依据的硬冲突。" });
        }

        const hardIssue = result.narrationIssues.find((issue) => issue.severity === "hard");
        if (hardIssue || !result.response.narration.trim()) {
          entry.narration = localDraft;
          entry.dialogue = result.response.dialogue?.length
            ? result.response.dialogue
            : buildLocalDialogue(events, state);
          if (entry.suggestedChoices) delete entry.suggestedChoices;
          validated = null;
          useToast().show(`AI 旁白信息不足，已改用本地叙事：${hardIssue?.detail ?? "旁白为空"}`, "warning");
        } else {
          entry.narration = result.response.narration;
          entry.dialogue = result.response.dialogue ?? [];
          validated = result.validated;
          aiApplied = true;
          if (result.dialogueFallback) {
            entry.dialogue = buildLocalDialogue(events, state);
            useToast().show("NPC 对白未通过生成或复核，本回合改用本地对白", "warning");
          } else if (result.dialogueRejected.length > 0) {
            console.warn("[worldloom] 对白复核剔除：", result.dialogueRejected);
          }
        }
        if (result.quality) entry.qualityScore = result.quality;

        const conflictReport = result.conflicts;
        if (conflictReport && !conflictReport.ok) {
          const blocking = conflictReport.conflicts.filter((c) => c.action === "reject");
          if (blocking.length > 0) {
            entry.narration = localDraft;
            entry.dialogue = buildLocalDialogue(events, state);
            if (entry.suggestedChoices) delete entry.suggestedChoices;
            validated = null;
            aiApplied = false;
            useToast().show(`AI 叙事与权威事实冲突，已改用本地叙事：${blocking[0].detail}`, "warning");
          } else {
            useToast().show(
              `AI 叙事有 ${conflictReport.conflicts.length} 处需要修正：${conflictReport.conflicts[0].detail}`,
              "warning",
            );
          }
        }
        if (result.unresolvedWorldConflict) {
          entry.narration = localDraft;
          entry.dialogue = buildLocalDialogue(events, state);
          delete entry.suggestedChoices;
          validated = null;
          aiApplied = false;
          useToast().show("校验 Agent 重写后仍发现事实冲突，已回退本地叙事并丢弃 AI 提议", "warning");
        }
        if (result.qualityRetries > 0) {
          const repHook = await runNarrativeHooks("on_repetition", {
            ...hookPayload,
            repetitionReport: { qualityRetries: result.qualityRetries },
          });
          requireCurrent();
          signal.throwIfAborted();
          if (repHook.failures) {
            for (const f of repHook.failures) {
              runtimeFailures.push({ scope: "game", channel: "narrative-hook", summary: `on_repetition 钩子 ${f.hookId} 失败: ${f.reason}` });
            }
          }
        }
        if (aiApplied && result.response?.suggestedChoices?.length) {
          entry.suggestedChoices = result.response.suggestedChoices.slice(0, 4).map((c) => {
            const a = suggestionToAction(c, playerId);
            return { id: c.id, text: c.text, actionType: a.type, parameters: a.parameters, targetIds: a.targetIds };
          });
        }
      } catch (e) {
        requireCurrent();
        if (priorEntry && turn.stored) throw e;
        aiApplied = false;
        validated = null;
        delete entry.suggestedChoices;
        entry.narration = localDraft;
        entry.dialogue = buildLocalDialogue(events, state);
        if ((e as Error).name !== "AbortError") {
          console.warn("[worldloom] AI 叙事失败，使用本地叙事：", e);
          const aiError = toAiError(e, resolveApiKey(aiConfig) || undefined);
          useToast().show(`AI 生成失败，本回合改用本地叙事：${errorMessage(aiError.type)}`, "warning");
          if (aiError.type !== "aborted") {
            const attachedFindings = (e as Error & { worldValidationFindings?: Array<{ severity: string; detail: string; evidence: string }> }).worldValidationFindings ?? [];
            runtimeFailures.push(
              ...attachedFindings.filter((finding) => finding.severity === "hard").map((finding) => ({
                scope: "game" as const,
                channel: "world-validation",
                summary: finding.detail,
                evidence: finding.evidence,
              })),
              { scope: "game", channel: "generation", summary: `${aiError.type}：${aiError.message}` },
            );
          }
        }
      } finally {
        if (current()) await ctx.refreshUsage();
      }
    }

    requireCurrent();
    if (signal.aborted) {
      if (priorEntry && turn.stored) signal.throwIfAborted();
      aiApplied = false;
      validated = null;
      delete entry.suggestedChoices;
      entry.narration = localDraft;
      entry.dialogue = buildLocalDialogue(events, state);
    }

    if (!aiApplied && (!entry.dialogue || entry.dialogue.length === 0)) {
      entry.dialogue = buildLocalDialogue(events, state);
    }

    const lastMove = [...narrativeEvents].reverse().find((e) => e.type === "PLAYER_MOVED");
    const arriveAt = lastMove ? String(lastMove.payload.toLocationId ?? "") : "";
    if (arriveAt) {
      const greetings = buildGreetings(state, arriveAt, 3);
      const existing = new Set((entry.dialogue ?? []).map((line) => `${line.characterId}#${line.text}`));
      const fresh = greetings.filter((line) => !existing.has(`${line.characterId}#${line.text}`));
      if (fresh.length > 0) entry.dialogue = [...fresh, ...(entry.dialogue ?? [])];
    }

    if (landProposalsEnabled && validated && aiApplied) {
      try {
        const committed = await ctx.landProposals(turnId, validated, runtimeFailures, { preparedId, expectedSeq, signal });
        requireCurrent();
        const added = committed.filter((event) => !entry.eventIds.includes(event.id));
        if (added.length) fence = runtime.committedFence;
        turn.events.push(...added);
        entry.eventIds.push(...added.map((e) => e.id));
        entry.eventTypes = [...(entry.eventTypes ?? []), ...added.map((e) => e.type)];
        entry.seq = runtime.getState().lastEventSeq;
      } catch (e) {
        requireCurrent();
        entry.narration = localDraft;
        entry.dialogue = buildLocalDialogue(events, runtime.getState());
        delete entry.suggestedChoices;
        useToast().show("世界草稿未提交，已改用本地叙事", "warning");
        runtimeFailures.push({ scope: "game", channel: "event-landing", summary: (e as Error).message });
      }
    }
    requireCurrent();
    if (!turn.stored) turn.entry = entry;
    // Reuse the original ID so a failed write leaves the previous entry intact.
    await narrativeHistoryRepository.put(entry, { fence, signal: writeSignal });
    requireCurrent();
    turn.entry = entry;
    const replacing = turn.stored;
    turn.stored = true;
    ctx.entries.value = replacing
      ? ctx.entries.value.map((item) => item.id === entry.id ? entry : item)
      : [...ctx.entries.value, entry];
    if (!priorEntry && runtimeFailures.length > 0 && !signal.aborted) {
      await ctx.correctRuntimeFailures(turnId, runtimeFailures, generationBudget, signal);
    } else if (!priorEntry && !signal.aborted && aiGenerationSucceeded && timelineMeta?.contextCorrections?.length) {
      try {
        await clearTimelineContextCorrections(state.timelineId, "game");
      } catch (error) {
        console.warn("[worldloom] 已通过的游戏上下文纠错未能清除：", (error as Error).message);
      }
    }
    if (landProposalsEnabled && current() && !signal.aborted) {
      void ctx.maybeCreateSummary(turnId).catch((error) => console.warn("[worldloom] 定期摘要未完成：", (error as Error).message));
    }
    return entry;
  }

  async function retryNarration(): Promise<void> {
    const turn = latestTurn.value;
    if (!turn || ctx.getRuntime() !== turn.runtime) return;
    if (ctx.submitting.value) {
      useToast().show("上一行动仍在结算中，请稍候", "warning");
      return;
    }
    ctx.submitting.value = true;
    try {
      await runNarration(turn, false);
      if (ctx.getRuntime() === turn.runtime) {
        useToast().show("已重写叙事文本；本回合的状态变化以首次落地为准（不会重复落地）", "info");
      }
    } catch (error) {
      if (ctx.getRuntime() === turn.runtime && (error as Error).name !== "AbortError") {
        useToast().show("叙事重写失败，当前记录已保留", "warning");
      }
    } finally {
      if (ctx.getRuntime() === turn.runtime) ctx.submitting.value = false;
    }
  }

  function stopGeneration(): void {
    activeController?.abort(new DOMException("用户中止", "AbortError"));
  }

  function resetNarration(): void {
    stopGeneration();
    activeController = undefined;
    latestTurn.value = undefined;
    generating.value = false;
    generationPreview.value = null;
  }

  return {
    generating,
    generationPreview,
    canRetryNarration,
    generateNarration,
    retryNarration,
    stopGeneration,
    resetNarration,
  };
}

