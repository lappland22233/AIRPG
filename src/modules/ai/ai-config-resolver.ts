/**
 * AI 配置解析（单一入口）：世界专属 → 全局 → 任意可用配置。
 *
 * 为什么需要它：设置页创建配置时并不绑定 worldId（`AiSettingsView` → `createDraft()`），
 * 记录只可能被 `aiConfigsRepository.globalConfigs()` 查到；而游戏运行时此前只查
 * `listForWorld(worldId)`，于是「配了 AI 却永远走本地叙事」——而且完全静默（无请求、无日志、
 * 界面直接显示「未配置 AI」）。这里统一口径，并顺带检查密钥是否可用，给出可执行提示。
 */

import type { AiConfig, AiTask } from "@/types/ai";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { resolveApiKey } from "./secure-config";

const REASONING_EFFORTS = new Set(["low", "medium", "high"]);
export const AI_TASKS = ["narration", "dialogue", "interaction", "memory", "npcAgency", "summary", "embedding", "worldGen", "trade", "world-validation"] as const;

/**
 * 旧配置兼容：`narrativeMode` 是 2026-10-20 新增字段，缺失时按 `split` 处理。
 * 任何从仓库读出的配置都应先过这里，避免把 `undefined` 当成第三种模式。
 */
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
  return {
    ...config,
    narrativeMode: config.narrativeMode === "combined" ? "combined" : "split",
    reasoningEffort: REASONING_EFFORTS.has(config.reasoningEffort ?? "") ? config.reasoningEffort : undefined,
    taskReasoningEffort,
    taskModels,
    memoryAutoManagement: config.memoryAutoManagement === true,
    aiEmbeddings: config.aiEmbeddings === true,
    aiSummaries: config.aiSummaries === true,
  };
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

/** 按优先级取配置：世界专属（最新的优先）→ 全局 → 任意；无配置返回 null */
export async function resolveAiConfigForWorld(worldId?: string): Promise<AiConfig | null> {
  const scoped = worldId ? await aiConfigsRepository.listForWorld(worldId) : [];
  const globals = await aiConfigsRepository.globalConfigs();
  const candidates = [...scoped, ...globals];
  if (candidates.length === 0) candidates.push(...(await aiConfigsRepository.getAll()));
  if (candidates.length === 0) return null;
  // 多个候选时优先「有可用密钥」的那个：否则用户会遇到「明明配了能用的，却挑了没密钥的」
  const usable = candidates.find((config) => !!resolveApiKey(config));
  return normalizeAiConfig(usable ?? candidates[0]);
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
