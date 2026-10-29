/**
 * 上下文构建：预算分配 + 超限降级。
 * 默认比例：固定前缀 ≤20%、当前状态与场景 ≤15%、近期上下文 ≤25%、
 * 检索记忆 ≤30%、输出与安全余量 ≥10%。
 * 超限降级顺序（按提示词 7.4）：删冗余环境描写 → 缩短普通对话 →
 * 合并可恢复摘要 → 降低低重要性记忆 → 旧非关键内容摘要 →
 * 保留 S 级与当前行动所需 A 级 → 仍超限则明确提示。
 */

import type { GameAction, MemoryRecord, RetrievalResult, SummaryRecord } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import type { PromptMessage } from "./prompt-builder";
import { PROMPT_VERSION } from "./prompt-builder";
import { buildPlayerActionText } from "./story-direction";
import { findPlayer } from "@/modules/engine/state-utils";

export interface ContextBudgetReport {
  maxTokens: number;
  used: { fixedPrefix: number; stateScene: number; recent: number; memories: number };
  limits: { fixedPrefix: number; stateScene: number; recent: number; memories: number; outputReserve: number };
  overLimit: boolean;
  /** 已应用的降级步骤（调试可见） */
  degradations: string[];
  warnings: string[];
}

export interface AssembledContext {
  messages: PromptMessage[];
  report: ContextBudgetReport;
  /** 注入的记忆（调试面板"本轮使用了哪些记忆"） */
  injectedMemories: MemoryRecord[];
}

/** Prompt cache 按公共前缀复用：从低变动频率到高变动频率排列。 */
export const CONTEXT_VOLATILITY_ORDER = [
  "fixed-prefix",
  "stable-constraints",
  "state-scene",
  "retrieved-memories",
  "recent-history",
  "player-action",
] as const;

/** 保守 Token 估算：CJK 每字≈1 token，ASCII≈0.3/字符（无精确分词器时的保守上界） */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let ascii = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) || // CJK 扩展 A
      (code >= 0xf900 && code <= 0xfaff) || // 兼容表意文字
      (code >= 0xff00 && code <= 0xffef) // 全角标点/字母
    ) {
      cjk += 1;
    } else if (code > 0x1f) ascii += 1;
  }
  return Math.ceil(cjk + ascii * 0.3);
}

export interface ContextBuildInput {
  state: GameState;
  action: GameAction;
  fixedPrefixMessage: PromptMessage;
  stateSceneText: string;
  recentText: string;
  retrieval: RetrievalResult | null;
  /** 事件摘要只辅助检索，绝不能覆盖权威状态与结构化记忆。 */
  summaries?: SummaryRecord[];
  /** 本轮输出约束（放在动态消息最后，避免和状态上下文混在一起） */
  constraintText?: string;
  maxContextTokens: number;
  ratios: { fixedPrefixRatio: number; stateSceneRatio: number; recentRatio: number; memoryRatio: number; outputReserveRatio: number };
}

export function assembleContext(input: ContextBuildInput): AssembledContext {
  const { state, action, fixedPrefixMessage, stateSceneText, recentText, retrieval, summaries = [], maxContextTokens, ratios } = input;
  const report: ContextBudgetReport = {
    maxTokens: maxContextTokens,
    used: { fixedPrefix: 0, stateScene: 0, recent: 0, memories: 0 },
    limits: {
      fixedPrefix: Math.floor(maxContextTokens * ratios.fixedPrefixRatio),
      stateScene: Math.floor(maxContextTokens * ratios.stateSceneRatio),
      recent: Math.floor(maxContextTokens * ratios.recentRatio),
      memories: Math.floor(maxContextTokens * ratios.memoryRatio),
      outputReserve: Math.floor(maxContextTokens * ratios.outputReserveRatio),
    },
    overLimit: false,
    degradations: [],
    warnings: [],
  };

  // 固定前缀（不降级——稳定前缀是缓存友好的基础）
  const fixedPrefix = fixedPrefixMessage.content;
  report.used.fixedPrefix = estimateTokens(fixedPrefix);
  if (report.used.fixedPrefix > report.limits.fixedPrefix) {
    report.warnings.push(`固定前缀超出预算（${report.used.fixedPrefix} > ${report.limits.fixedPrefix}），请精简世界规则`);
  }

  // 状态/地点比逐轮对话和玩家行动更少变化，先放在动态上下文里。
  // 行动与约束单独计入预算，但稳定约束会在消息序列中靠前，行动永远放末尾。
  let stateScene = stateSceneText;
  const actionText = buildPlayerActionText(action, !!state.world.godMode?.enabled);
  const constraintText = input.constraintText?.trim() ?? "";
  const stateSceneTokens = (): number => estimateTokens(stateScene) + estimateTokens(actionText) + estimateTokens(constraintText);
  report.used.stateScene = stateSceneTokens();
  if (report.used.stateScene > report.limits.stateScene) {
    const location = state.world.locations.find((l) => l.id === findPlayer(state)?.locationId);
    if (location) {
      stateScene = stateScene.replace(location.description, location.description.slice(0, 40) + "…");
      report.degradations.push("删除冗余环境描写（截断地点长描述）");
      report.used.stateScene = stateSceneTokens();
    }
  }

  // 近期上下文（降级步骤 2：缩短普通对话历史 = 只保留最近 60%）
  let recent = recentText;
  report.used.recent = estimateTokens(recent);
  if (report.used.recent > report.limits.recent) {
    const lines = recent.split("\n");
    const keep = Math.max(1, Math.floor(lines.length * 0.6));
    recent = lines.slice(-keep).join("\n");
    report.degradations.push(`缩短普通对话历史（${lines.length} → ${keep} 行）`);
    report.used.recent = estimateTokens(recent);
  }

  // 检索记忆（降级步骤 4/6：按分数从低到高剔除，S 级与当前行动相关 A 级保留）
  const summariesText = summaries.map((summary) => {
    const facts = summary.keyFacts.slice(0, 12).join("\n");
    return `- [事件摘要 ${summary.fromSeq}-${summary.toSeq}，仅作检索线索] ${summary.content.slice(0, 1800)}${facts ? `\n  可追溯关键事实：\n  ${facts}` : ""}`;
  }).join("\n");
  let summaryContext = summariesText ? `【较早事件摘要，不是权威状态】\n${summariesText}` : "";
  let retrievedMemoryText = "";
  let memoriesText = summaryContext;
  const injected: MemoryRecord[] = [];
  if (retrieval && retrieval.hits.length > 0) {
    let hits = [...retrieval.hits];
    const memoryLines = (): string => hits.map((h) => `- [${h.memory.importanceLevel}] ${h.memory.content}`).join("\n");
    const combine = (): string => [summaryContext, memoryLines()].filter(Boolean).join("\n");
    retrievedMemoryText = memoryLines();
    memoriesText = combine();
    report.used.memories = estimateTokens(memoriesText);
    if (report.used.memories > report.limits.memories) {
      const sceneIds = new Set([
        ...[...state.characters.values()].filter((c) => c.alive).map((c) => c.id),
        ...[...state.quests.values()].filter((q) => q.status === "active").map((q) => q.id),
      ]);
      // 从低分往高分剔除；S 级与场景相关记忆强制保留
      hits.sort((a, b) => a.score - b.score);
      const kept: typeof hits = [];
      for (const hit of hits) {
        const essential =
          hit.memory.importanceLevel === "S" ||
          hit.memory.subjectIds.some((id) => sceneIds.has(id));
        if (!essential) continue;
        kept.push(hit);
      }
      // 重新按分数排序并重建文本
      kept.sort((a, b) => b.score - a.score);
      const droppedCount = hits.length - kept.length;
      hits = kept;
      retrievedMemoryText = memoryLines();
      memoriesText = combine();
      report.used.memories = estimateTokens(memoriesText);
      report.degradations.push(`降低低重要性记忆注入数量（${hits.length + droppedCount} → ${kept.length} 条，S 级与场景相关记忆保留）`);
    }
    injected.push(...hits.map((h) => h.memory));
  }
  if (estimateTokens(memoriesText) > report.limits.memories && summariesText) {
    const remainingTokens = Math.max(0, report.limits.memories - estimateTokens(retrievedMemoryText));
    const budgetChars = Math.max(0, remainingTokens * 2);
    summaryContext = budgetChars > 40
      ? `【较早事件摘要，不是权威状态】\n${summariesText.slice(0, budgetChars)}`
      : "";
    memoriesText = [summaryContext, retrievedMemoryText].filter(Boolean).join("\n");
    report.degradations.push("压缩较早事件摘要以符合记忆预算");
    report.used.memories = estimateTokens(memoriesText);
  }

  const totalUsed = report.used.fixedPrefix + report.used.stateScene + report.used.recent + report.used.memories;
  const available = maxContextTokens - report.limits.outputReserve;
  if (totalUsed > available) {
    report.overLimit = true;
    report.warnings.push(
      `上下文仍超限（已用 ${totalUsed} > 可用 ${available}）。S 级事实与当前行动所需记忆已保留；请精简世界与记忆内容或更换大窗口模型。`,
    );
  }

  // 独立消息保留每一层的边界，排序规则也集中定义，避免新上下文被误插到前缀。
  const messages: PromptMessage[] = [fixedPrefixMessage];
  const layers: Array<{
    kind: Exclude<(typeof CONTEXT_VOLATILITY_ORDER)[number], "fixed-prefix">;
    message: PromptMessage;
  }> = [];
  if (constraintText) layers.push({ kind: "stable-constraints", message: { role: "system", content: constraintText } });
  if (stateScene) layers.push({ kind: "state-scene", message: { role: "user", content: stateScene } });
  if (memoriesText) layers.push({ kind: "retrieved-memories", message: { role: "user", content: `【检索到的历史记忆】\n${memoriesText}` } });
  if (recent) layers.push({ kind: "recent-history", message: { role: "user", content: `【近期记录】\n${recent}` } });
  layers.push({ kind: "player-action", message: { role: "user", content: actionText } });
  const rank = (kind: (typeof layers)[number]["kind"]): number => CONTEXT_VOLATILITY_ORDER.indexOf(kind);
  layers.sort((a, b) => rank(a.kind) - rank(b.kind));
  messages.push(...layers.map((layer) => layer.message));

  return { messages, report, injectedMemories: injected };
}

export { PROMPT_VERSION };
