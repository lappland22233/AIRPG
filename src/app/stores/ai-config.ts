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
  maskKey,
  resolveApiKey,
  setMemoryKey,
  stripSecrets,
} from "@/modules/ai/secure-config";
import { createAdapter } from "@/modules/ai/providers/adapter-registry";
import { AI_TEXT_TASKS, MAX_DIALOGUE_CHARACTERS, MAX_DIALOGUE_SPEAKERS, isValidOutputTokenLimit, normalizeAiConfig } from "@/modules/ai/ai-config-resolver";
import { AGENT_LIMIT_KEYS, isValidAgentLimit } from "@/modules/ai/agent-limits";
import type { AiConfig } from "@/types";

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
  latencyMs: number;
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
    const toSave = stripSecrets(config);
    // 表单允许空 key 表示「不更改」。读取当前 store/IDB 的配置，避免在
    // 尚未 loadConfigs 的编辑路径中丢失本地密钥。
    const existing = configs.value.find((item) => item.id === config.id)
      ?? (await aiConfigsRepository.get(config.id));
    const existingKey = existing ? resolveApiKey(existing) : resolveApiKey(config);
    const effectiveKey = keyInput?.length ? keyInput : existingKey;
    toSave.apiKeyStorage = storeLocally ? "local" : "memory";
    delete toSave.apiKey;
    if (storeLocally && effectiveKey) toSave.apiKey = effectiveKey;

    await aiConfigsRepository.put(toSave);
    // 只在持久化成功后迁移会话密钥，写库失败时旧凭证仍然有效。
    if (storeLocally) clearMemoryKey(config.id);
    else if (effectiveKey) setMemoryKey(config.id, effectiveKey);
    const index = configs.value.findIndex((c) => c.id === config.id);
    if (index >= 0) configs.value[index] = toSave;
    else configs.value.push(toSave);
  }

  async function deleteConfig(id: string): Promise<void> {
    await aiConfigsRepository.delete(id);
    clearKeyEverywhere(id);
    configs.value = configs.value.filter((c) => c.id !== id);
  }

  /** 生效密钥（本地保存 > 会话内存） */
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
    try {
      const key = keyInput || effectiveKey(config);
      if (!key) return { ok: false, message: "尚未设置 API Key", latencyMs: 0 };
      const adapter = createAdapter({ ...config, apiKey: key });
      const result = await adapter.chat({
        model: config.modelName,
        messages: [{ role: "user", content: "ping" }],
        maxTokens: 16,
        jsonMode: false,
        stream: false,
        apiKey: key,
        baseUrl: config.apiBaseUrl,
        timeoutMs: Math.min(config.requestTimeoutMs, 20000),
      });
      const latency = Date.now() - started;
      if (result.content) return { ok: true, message: "连接成功", latencyMs: latency };
      return { ok: false, message: "服务商返回空内容", latencyMs: latency };
    } catch (e) {
      return { ok: false, message: (e as Error).message, latencyMs: Date.now() - started };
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
    keyDisplay,
    testConnection,
  };
});
