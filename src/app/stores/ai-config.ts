/**
 * AI 配置 Store：供应商配置 CRUD + 密钥安全管理 + 连接测试。
 * 密钥策略（P1-7）：默认仅会话内存；用户显式选择「本地保存」时写入
 * **IndexedDB 的 AI 配置记录**（`AiConfig.apiKey`）——不存在 localStorage 副本。
 */

import { defineStore } from "pinia";
import { ref } from "vue";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { uuid } from "@/db/uuid";
import {
  clearKeyEverywhere,
  clearMemoryKey,
  encryptApiKey,
  isEncryptedKey,
  maskKey,
  resolveApiKey,
  resolveApiKeyAsync,
  setMemoryKey,
  stripSecrets,
} from "@/modules/ai/secure-config";
import { createAdapter, hasAdapter } from "@/modules/ai/providers/adapter-registry";
import { toAiError } from "@/modules/ai/error-classifier";
import { AI_TASK_LABELS, AI_TEXT_TASKS, MAX_DIALOGUE_CHARACTERS, MAX_DIALOGUE_SPEAKERS, activeGlobalConfigId, isValidOutputTokenLimit, normalizeAiConfig, setActiveGlobalConfigId, tokenBudgetConflicts } from "@/modules/ai/ai-config-resolver";
import { AGENT_LIMIT_KEYS, isValidAgentLimit } from "@/modules/ai/agent-limits";
import type { AiConfig } from "@/types";

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
}

/** 适配器 ID 一律按去空白后的规范化值处理：带空格/制表符的历史输入不应被判为「未注册」。 */
export function normalizeProviderName(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 在保存和测试时校验，不能依赖非 form 提交的浏览器控件校验。 */
function validateConfig(config: AiConfig): void {
  const providerName = normalizeProviderName(config.providerName);
  if (!providerName || !hasAdapter(providerName)) {
    throw new Error("AI 适配器未注册，请选择已注册的适配器或启用对应插件");
  }
  if (!config.modelName?.trim()) throw new Error("模型名称不能为空");
  let url: URL;
  try { url = new URL(config.apiBaseUrl); } catch { throw new Error("API Base URL 必须是有效的 HTTP 或 HTTPS 地址"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.search || url.hash) {
    throw new Error("API Base URL 必须是无凭证、查询参数或片段的 HTTP 或 HTTPS 地址");
  }
  if (!Number.isSafeInteger(config.requestTimeoutMs) || config.requestTimeoutMs < 1000 || config.requestTimeoutMs > 2147483647) {
    throw new Error("请求超时必须是 1000–2147483647 毫秒之间的整数");
  }
  if (!Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 2) throw new Error("Temperature 必须在 0–2 之间");
  if (!Number.isFinite(config.topP) || config.topP < 0 || config.topP > 1) throw new Error("Top P 必须在 0–1 之间");
  const contextWindow: unknown = config.modelProfile?.contextWindow;
  if (contextWindow !== undefined && contextWindow !== null && contextWindow !== "" && !isValidOutputTokenLimit(contextWindow)) {
    throw new Error("上下文窗口必须留空或填写大于 0 的整数");
  }
}

export const useAiConfigStore = defineStore("ai-config", () => {
  const configs = ref<AiConfig[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  /** 会话内正在编辑的密钥输入（不落库） */
  const draftKeys = ref<Record<string, string>>({});

  async function loadConfigs(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      configs.value = (await aiConfigsRepository.getAll()).map(normalizeAiConfig);
      await Promise.all(configs.value.map(resolveApiKeyAsync));
    } catch (e) {
      error.value = (e as Error).message;
    } finally {
      loading.value = false;
    }
  }

  function getConfig(id: string): AiConfig | undefined {
    return configs.value.find((c) => c.id === id);
  }

  /** 新建默认配置 */
  function createDraft(worldId?: string): AiConfig {
    const now = Date.now();
    return {
      id: uuid(),
      worldId,
      providerName: "openai-compatible",
      apiBaseUrl: "https://api.openai.com/v1",
      apiKeyStorage: "memory",
      modelName: "gpt-4o-mini",
      requestTimeoutMs: 60000,
      maxOutputTokens: 8192,
      temperature: 0.8,
      topP: 0.95,
      taskReasoningEffort: {},
      taskModels: {},
      taskMaxOutputTokens: {},
      memoryAutoManagement: false,
      aiEmbeddings: false,
      aiSummaries: false,
      streaming: true,
      jsonMode: true,
      customHeaders: {},
      extraParams: {},
      modelProfile: {
        id: uuid(),
        providerId: "openai-compatible",
        modelName: "gpt-4o-mini",
        supportsJsonMode: true,
        supportsPromptCaching: "unknown",
        supportsStreaming: true,
        currency: "USD",
      },
      cacheConfig: { supportsCaching: "unknown" },
      // 运行时 Agent 按角色分工，额度留空时使用默认值。
      narrativeMode: "agent",
      createdAt: now,
      updatedAt: now,
    };
  }

  /** 保存配置（密钥按策略处理：local = 写入本记录（IndexedDB）；memory = 仅会话内存） */
  async function saveConfig(config: AiConfig, keyInput?: string, storeLocally = false): Promise<void> {
    validateConfig(config);
    if (!isValidOutputTokenLimit(config.maxOutputTokens)) throw new Error("通用输出 Token 上限必须是大于 0 的整数");
    if ((config.dialogueMaxSpeakers !== undefined && (!isValidOutputTokenLimit(config.dialogueMaxSpeakers) || config.dialogueMaxSpeakers > MAX_DIALOGUE_SPEAKERS)) ||
      (config.dialogueMaxCharacters !== undefined && (!isValidOutputTokenLimit(config.dialogueMaxCharacters) || config.dialogueMaxCharacters > MAX_DIALOGUE_CHARACTERS))) {
      throw new Error("对白人数需为 1–20，单条长度需为 1–2000");
    }
    if (AI_TEXT_TASKS.some((task) => config.taskMaxOutputTokens?.[task] !== undefined && !isValidOutputTokenLimit(config.taskMaxOutputTokens[task]))) {
      throw new Error("任务输出 Token 上限必须留空或填写大于 0 的整数");
    }
    if (AGENT_LIMIT_KEYS.some((key) => config.agentConfig?.[key] !== undefined && !isValidAgentLimit(key, config.agentConfig[key]))) {
      throw new Error("Agent 回合额度必须留空或填写有效的正整数，耗时不得超过 2147483647 毫秒");
    }
    // 预算必须大于单次输出上限：否则预扣阶段必然失败，连请求都不会发出（日志里只剩一条「预算已耗尽」）。
    const budgetConflicts = tokenBudgetConflicts(config);
    if (budgetConflicts.length) {
      const detail = budgetConflicts.map((item) => `${AI_TASK_LABELS[item.task]} ${item.outputTokens}`).join("、");
      throw new Error(
        `「每回合输入及输出 Token 预算」${config.agentConfig?.maxTotalTokens} 必须大于各任务的单次输出上限（输入估算还要另算），否则请求在发出前就会被拒绝且不留请求日志：${detail}。请提高预算或降低这些任务的输出上限。`,
      );
    }
    const toSave = stripSecrets(config);
    toSave.providerName = normalizeProviderName(toSave.providerName);
    toSave.modelName = toSave.modelName.trim();
    toSave.apiBaseUrl = toSave.apiBaseUrl.trim().replace(/\/+$/, "");
    toSave.updatedAt = Date.now();
    if ((toSave.modelProfile.contextWindow as unknown) === "" || toSave.modelProfile.contextWindow === null) delete toSave.modelProfile.contextWindow;
    // 表单允许空 key 表示「不更改」。读取当前 store/IDB 的配置，避免在
    // 尚未 loadConfigs 的编辑路径中丢失本地密钥。
    const existing = configs.value.find((item) => item.id === config.id)
      ?? (await aiConfigsRepository.get(config.id));
    const stored = existing ?? config;
    if (isEncryptedKey(keyInput)) throw new Error("请输入服务商提供的 API Key。");
    const effectiveKey = keyInput || await resolveApiKeyAsync(stored);
    toSave.apiKeyStorage = storeLocally ? "local" : "memory";
    delete toSave.apiKey;
    if (!keyInput && stored.apiKeyStorage === "local" && isEncryptedKey(stored.apiKey)) {
      if (storeLocally) toSave.apiKey = stored.apiKey;
      else if (!effectiveKey) throw new Error("无法读取保存的 API Key，请重新输入后再切换为会话保存。");
    } else if (storeLocally && effectiveKey) {
      toSave.apiKey = await encryptApiKey(effectiveKey);
    }

    await aiConfigsRepository.put(toSave);
    // 只在持久化成功后迁移会话密钥，写库失败时旧凭证仍然有效。
    if (effectiveKey && (!storeLocally || isEncryptedKey(toSave.apiKey))) {
      setMemoryKey(config.id, effectiveKey, toSave.apiKey);
    } else {
      clearMemoryKey(config.id);
    }
    const index = configs.value.findIndex((c) => c.id === config.id);
    if (index >= 0) configs.value[index] = toSave;
    else configs.value.push(toSave);
  }

  async function deleteConfig(id: string): Promise<void> {
    await aiConfigsRepository.delete(id);
    if (activeGlobalConfigId() === id) setActiveGlobalConfigId(null);
    clearKeyEverywhere(id);
    configs.value = configs.value.filter((c) => c.id !== id);
  }

  /** 生效密钥（本地保存 > 会话内存），支持 Electron 加密解密 */
  async function effectiveKeyAsync(config: AiConfig): Promise<string> {
    return resolveApiKeyAsync(config);
  }

  /** 生效密钥（同步版本，加密密钥回退到内存） */
  function effectiveKey(config: AiConfig): string {
    return resolveApiKey(config);
  }

  function keyDisplay(config: AiConfig): string {
    const key = effectiveKey(config);
    return maskKey(key);
  }

  /** 连接测试：发送最小请求验证配置 */
  async function testConnection(config: AiConfig, keyInput?: string): Promise<ConnectionTestResult> {
    const started = Date.now();
    try { validateConfig(config); } catch (error) {
      return { ok: false, message: (error as Error).message, latencyMs: 0 };
    }
    try {
      const key = keyInput || await effectiveKeyAsync(config);
      if (!key || isEncryptedKey(key)) return { ok: false, message: "没有可用的 API Key，请重新输入。", latencyMs: 0 };
      const baseUrl = config.apiBaseUrl.trim().replace(/\/+$/, "");
      const adapter = createAdapter({
        ...config,
        providerName: normalizeProviderName(config.providerName),
        apiBaseUrl: baseUrl,
        apiKey: key,
      });
      const result = await adapter.chat({
        model: config.modelName.trim(),
        messages: [{ role: "user", content: "ping" }],
        maxTokens: 16,
        jsonMode: false,
        stream: false,
        apiKey: key,
        baseUrl,
        timeoutMs: Math.min(config.requestTimeoutMs, 20000),
        customHeaders: config.customHeaders,
        extraParams: config.extraParams,
      });
      const latency = Date.now() - started;
      if (result.content) return { ok: true, message: "基础非流式聊天连接成功（未测试流式、JSON、任务模型或向量能力）", latencyMs: latency };
      return { ok: false, message: "服务商返回空内容", latencyMs: latency };
    } catch (e) {
      return { ok: false, message: toAiError(e, keyInput || effectiveKey(config)).message, latencyMs: Date.now() - started };
    }
  }

  return {
    configs,
    loading,
    error,
    draftKeys,
    loadConfigs,
    getConfig,
    createDraft,
    saveConfig,
    deleteConfig,
    effectiveKey,
    effectiveKeyAsync,
    keyDisplay,
    testConnection,
  };
});
