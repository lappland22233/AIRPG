/**
 * AI 配置解析（单一入口）：世界专属 → 全局 → 任意可用配置。
 *
 * 为什么需要它：设置页创建配置时并不绑定 worldId（`AiSettingsView` → `createDraft()`），
 * 记录只可能被 `aiConfigsRepository.globalConfigs()` 查到；而游戏运行时此前只查
 * `listForWorld(worldId)`，于是「配了 AI 却永远走本地叙事」——而且完全静默（无请求、无日志、
 * 界面直接显示「未配置 AI」）。这里统一口径，并顺带检查密钥是否可用，给出可执行提示。
 */

import type { AiConfig, AiTask, AiTextTask } from "@/types/ai";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { resolveApiKey, resolveApiKeyAsync } from "./secure-config";
import { isValidAgentLimit } from "./agent-limits";

const REASONING_EFFORTS = new Set(["low", "medium", "high"]);
export const AI_TASKS = ["narration", "dialogue", "interaction", "memory", "npcAgency", "summary", "embedding", "worldGen", "trade", "world-validation"] as const;
export const AI_TEXT_TASKS: readonly AiTextTask[] = AI_TASKS.filter((task): task is AiTextTask => task !== "embedding");
export const AI_TASK_LABELS: Record<AiTask, string> = {
  narration: "旁白", dialogue: "对话", interaction: "交谈行动", memory: "记忆管理",
  npcAgency: "NPC 自主行动", summary: "记忆摘要", embedding: "向量嵌入", worldGen: "世界生成", trade: "交易协商", "world-validation": "世界校验",
};
const LEGACY_WORLD_GENERATION_MIN_TOKENS = 4000;
export const DEFAULT_PROVIDER_NAME = "openai-compatible";
const FALLBACK_OUTPUT_TOKENS = 2000;
export const DEFAULT_DIALOGUE_MAX_SPEAKERS = 3;
export const DEFAULT_DIALOGUE_MAX_CHARACTERS = 300;
export const MAX_DIALOGUE_SPEAKERS = 20;
export const MAX_DIALOGUE_CHARACTERS = 2000;

export function dialogueLimitsForConfig(config: AiConfig): { maxSpeakers: number; maxCharacters: number } {
  const valid = (value: unknown, max: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= max;
  return {
    maxSpeakers: valid(config.dialogueMaxSpeakers, MAX_DIALOGUE_SPEAKERS) ? config.dialogueMaxSpeakers : DEFAULT_DIALOGUE_MAX_SPEAKERS,
    maxCharacters: valid(config.dialogueMaxCharacters, MAX_DIALOGUE_CHARACTERS) ? config.dialogueMaxCharacters : DEFAULT_DIALOGUE_MAX_CHARACTERS,
  };
}

export function isValidOutputTokenLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** All legacy generation modes migrate to the bounded runtime Agent pipeline. */
export function normalizeAiConfig(config: AiConfig): AiConfig {
  const taskReasoningEffort = Object.fromEntries(
    AI_TASKS.flatMap((task) => {
      const value = config.taskReasoningEffort?.[task];
      return value === "provider-default" || REASONING_EFFORTS.has(value ?? "") ? [[task, value]] : [];
    }),
  ) as AiConfig["taskReasoningEffort"];
  const taskModels = Object.fromEntries(AI_TASKS.flatMap((task) => {
    const value = config.taskModels?.[task];
    return typeof value === "string" && value.trim() ? [[task, value.trim().slice(0, 120)]] : [];
  })) as AiConfig["taskModels"];
  const taskMaxOutputTokens = Object.fromEntries(AI_TEXT_TASKS.flatMap((task) => {
    const value = config.taskMaxOutputTokens?.[task];
    return isValidOutputTokenLimit(value) ? [[task, value]] : [];
  })) as AiConfig["taskMaxOutputTokens"];
  return {
    ...config,
    // 早期记录的 providerName 可能缺失或只有空白（该字段曾经不参与适配器选择），
    // 这里只补默认值；非空的未知 ID 保持原样，避免把插件适配器静默改到兼容接口。
    providerName: config.providerName?.trim() || DEFAULT_PROVIDER_NAME,
    // 旧版界面将 select 的布尔值存成字符串，读取时修复而不丢弃其他缓存设置。
    cacheConfig: {
      ...config.cacheConfig,
      supportsCaching: (config.cacheConfig?.supportsCaching as unknown) === "true" ? true
        : (config.cacheConfig?.supportsCaching as unknown) === "false" ? false
        : config.cacheConfig?.supportsCaching ?? "unknown",
    },
    narrativeMode: "agent",
    reasoningEffort: REASONING_EFFORTS.has(config.reasoningEffort ?? "") ? config.reasoningEffort : undefined,
    taskReasoningEffort,
    taskModels,
    taskMaxOutputTokens,
    memoryAutoManagement: config.memoryAutoManagement === true,
    aiEmbeddings: config.aiEmbeddings === true,
    aiSummaries: config.aiSummaries === true,
  };
}

/** 任务覆盖独立于通用上限；旧世界生成配置未覆盖时保留原有的 4000 下限。 */
export function maxOutputTokensForTask(config: AiConfig, task: AiTextTask): number {
  const override = config.taskMaxOutputTokens?.[task];
  if (isValidOutputTokenLimit(override)) return override;
  const general = isValidOutputTokenLimit(config.maxOutputTokens) ? config.maxOutputTokens : FALLBACK_OUTPUT_TOKENS;
  return task === "worldGen" ? Math.max(general, LEGACY_WORLD_GENERATION_MIN_TOKENS) : general;
}

/** 综合生成一次处理旁白和对白，使用两项有效上限中的较大值。 */
export function maxOutputTokensForCombined(config: AiConfig): number {
  return Math.max(maxOutputTokensForTask(config, "narration"), maxOutputTokensForTask(config, "dialogue"));
}

/**
 * 单次输出上限不低于回合 Token 预算的任务：预扣要求「输入估算 + 输出上限 ≤ 预算」，
 * 而输入估算恒大于 0，因此这类任务必然在发出请求前被拒（请求日志里不会留下记录）。
 */
export function tokenBudgetConflicts(config: AiConfig): Array<{ task: AiTextTask; outputTokens: number; budget: number }> {
  const budget = config.agentConfig?.maxTotalTokens;
  if (!isValidAgentLimit("maxTotalTokens", budget)) return [];
  const minInputEstimate = 500;
  return AI_TEXT_TASKS.flatMap((task) => {
    const outputTokens = maxOutputTokensForTask(config, task);
    return outputTokens + minInputEstimate >= budget ? [{ task, outputTokens, budget }] : [];
  });
}

export function reasoningEffortForTask(config: AiConfig, task?: AiTask): AiConfig["reasoningEffort"] {
  if (!task) return config.reasoningEffort;
  const override = config.taskReasoningEffort?.[task];
  if (override === "provider-default") return undefined;
  return override ?? config.reasoningEffort;
}

/** 任务级模型覆盖；所有任务仍共用该配置的 provider、base URL 和密钥。 */
export function modelNameForTask(config: AiConfig, task: AiTask): string {
  return config.taskModels?.[task]?.trim() || config.modelName;
}

/** 单次综合生成同时覆盖旁白和对白，选用两项中较高的有效强度。 */
export function reasoningEffortForCombined(config: AiConfig): AiConfig["reasoningEffort"] {
  const efforts = [reasoningEffortForTask(config, "narration"), reasoningEffortForTask(config, "dialogue")];
  const rank: Record<NonNullable<AiConfig["reasoningEffort"]>, number> = { low: 1, medium: 2, high: 3 };
  return efforts.filter((value): value is NonNullable<typeof value> => !!value).sort((a, b) => rank[b] - rank[a])[0];
}

const ACTIVE_GLOBAL_CONFIG_KEY = "worldloom:active-ai-config";
let sessionSelection: string | null = null;

/** 只保存配置标识，不保存密钥；浏览器禁用存储时退回当前页面会话。 */
export function activeGlobalConfigId(): string | null {
  try { return localStorage.getItem(ACTIVE_GLOBAL_CONFIG_KEY); } catch { return sessionSelection; }
}

export function setActiveGlobalConfigId(id: string | null): void {
  sessionSelection = id;
  try {
    if (id) localStorage.setItem(ACTIVE_GLOBAL_CONFIG_KEY, id);
    else localStorage.removeItem(ACTIVE_GLOBAL_CONFIG_KEY);
  } catch { /* session-only selection */ }
}

function sortedConfigs(configs: AiConfig[]): AiConfig[] {
  return [...configs].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
}

async function preferredConfig(configs: AiConfig[]): Promise<AiConfig | undefined> {
  for (const config of configs) {
    if (await resolveApiKeyAsync(config)) return config;
  }
  return configs[0];
}

/** 世界专属优先；全局选定后即使密钥暂不可用也不静默换到其他配置。 */
export async function resolveAiConfigForWorld(worldId?: string): Promise<AiConfig | null> {
  const scoped = sortedConfigs(worldId ? await aiConfigsRepository.listForWorld(worldId) : []);
  const worldConfig = await preferredConfig(scoped);
  if (worldConfig) return normalizeAiConfig(worldConfig);
  const globals = sortedConfigs(await aiConfigsRepository.globalConfigs());
  const selectedId = activeGlobalConfigId();
  if (selectedId) {
    const selected = globals.find((config) => config.id === selectedId);
    if (!selected) return null;
    await resolveApiKeyAsync(selected);
    return normalizeAiConfig(selected);
  }
  const initial = await preferredConfig(globals);
  if (!initial) return null;
  setActiveGlobalConfigId(initial.id);
  return normalizeAiConfig(initial);
}

/** 需要真正可用的配置时使用（如世界生成）：缺配置或缺密钥都抛出可执行提示 */
export async function requireAiConfigForWorld(worldId?: string): Promise<AiConfig> {
  const config = await resolveAiConfigForWorld(worldId);
  if (!config) {
    throw new Error("尚未配置 AI 模型：请先到「AI 设置」添加一个 OpenAI 兼容配置（含密钥与模型名）再重试。");
  }
  if (!resolveApiKey(config)) {
    throw new Error(
      `AI 配置「${config.modelName}」没有可用密钥：请到「AI 设置」重新填写密钥（仅存于 IndexedDB 与会话内存）。`,
    );
  }
  return config;
}
