/**
 * AI 配置解析回归（真实故障：设置页创建的配置不绑定 worldId，而运行时只查世界专属 →
 * aiConfig 恒为 null，游戏里一次都不调用模型，且完全静默）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeGlobalConfigId, setActiveGlobalConfigId, resolveAiConfigForWorld, requireAiConfigForWorld, reasoningEffortForCombined, reasoningEffortForTask, modelNameForTask, normalizeAiConfig, maxOutputTokensForTask, maxOutputTokensForCombined } from "@/modules/ai/ai-config-resolver";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { resolveApiKey, setMemoryKey } from "@/modules/ai/secure-config";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { AiConfig } from "@/types/ai";

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    id: overrides.id ?? "cfg-global",
    providerName: "openai-compatible",
    apiBaseUrl: "https://api.example.com/v1",
    apiKeyStorage: "memory",
    modelName: "gpt-test",
    requestTimeoutMs: 5000,
    maxOutputTokens: 2000,
    temperature: 0.8,
    topP: 0.95,
    streaming: false,
    jsonMode: true,
    customHeaders: {},
    extraParams: {},
    modelProfile: {
      id: "p1", providerId: "openai-compatible", modelName: "gpt-test",
      supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD",
    },
    cacheConfig: { supportsCaching: "unknown" },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

describe("AI 配置解析", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterEach(() => vi.unstubAllGlobals());

  it("hydrates a cold-start desktop credential through the world resolver", async () => {
    const decryptSecret = vi.fn().mockResolvedValue("restored-key");
    vi.stubGlobal("window", { electronAPI: { decryptSecret } });
    await aiConfigsRepository.put(config({ id: "cold-start", apiKeyStorage: "local", apiKey: "enc:ciphertext" }));
    setActiveGlobalConfigId("cold-start");

    const resolved = await requireAiConfigForWorld("world-desktop");
    expect(decryptSecret).toHaveBeenCalledWith("ciphertext");
    expect(resolveApiKey(resolved)).toBe("restored-key");
    expect(resolved.apiKey).toBe("enc:ciphertext");
    expect((await aiConfigsRepository.get("cold-start"))?.apiKey).toBe("enc:ciphertext");
  });

  it("detects an updated encrypted credential even with the old one cached", async () => {
    const decryptSecret = vi.fn().mockResolvedValue("new-key");
    vi.stubGlobal("window", { electronAPI: { decryptSecret } });
    setMemoryKey("rotated", "old-key", "enc:old-ciphertext");
    await aiConfigsRepository.put(config({ id: "rotated", apiKeyStorage: "local", apiKey: "enc:new-ciphertext" }));
    setActiveGlobalConfigId("rotated");

    const resolved = await requireAiConfigForWorld("world-desktop");
    expect(decryptSecret).toHaveBeenCalledWith("new-ciphertext");
    expect(resolveApiKey(resolved)).toBe("new-key");
  });

  it("只有全局配置（无 worldId）时也能被解析到——这是游戏内 AI 不生效的直接原因", async () => {
    const globalConfig = config({ id: "cfg-global-only" });
    await aiConfigsRepository.put(globalConfig);

    const resolved = await resolveAiConfigForWorld("world-gray-harbor");
    expect(resolved?.id).toBe("cfg-global-only");
    // 旧实现（只查 listForWorld）会得到 null
    expect(await aiConfigsRepository.listForWorld("world-gray-harbor")).toHaveLength(0);
  });

  it("世界专属配置优先于全局配置", async () => {
    await aiConfigsRepository.put(config({ id: "cfg-global", worldId: undefined }));
    await aiConfigsRepository.put(config({ id: "cfg-scoped", worldId: "world-x" }));
    expect((await resolveAiConfigForWorld("world-x"))?.id).toBe("cfg-scoped");
    // 其它世界回退全局
    expect((await resolveAiConfigForWorld("world-y"))?.id).toBe("cfg-global");
  });

  it("多候选时优先有可用密钥的那个（避免挑中没密钥的配置）", async () => {
    await aiConfigsRepository.put(config({ id: "cfg-no-key", apiKeyStorage: "local", apiKey: undefined }));
    await aiConfigsRepository.put(config({ id: "cfg-with-key", apiKeyStorage: "local", apiKey: "sk-test-12345678" }));
    expect((await resolveAiConfigForWorld("world-z"))?.id).toBe("cfg-with-key");
  });

  it("明确选择全局配置后不会因缺少密钥而静默换用其他配置", async () => {
    await aiConfigsRepository.put(config({ id: "selected", apiKeyStorage: "memory" }));
    await aiConfigsRepository.put(config({ id: "other", apiKeyStorage: "local", apiKey: "other-secret" }));
    setActiveGlobalConfigId("selected");
    expect((await resolveAiConfigForWorld("world-z"))?.id).toBe("selected");
    await expect(requireAiConfigForWorld("world-z")).rejects.toThrow(/没有可用密钥/);
    setActiveGlobalConfigId("other");
    expect((await requireAiConfigForWorld("world-z")).id).toBe("other");
    expect(activeGlobalConfigId()).toBe("other");
  });

  it("旧配置使用稳定顺序自动选择；其他世界的专属配置不能作为全局配置", async () => {
    await aiConfigsRepository.put(config({ id: "global-old", updatedAt: 1, apiKeyStorage: "local", apiKey: "old" }));
    await aiConfigsRepository.put(config({ id: "global-new", updatedAt: 2, apiKeyStorage: "local", apiKey: "new" }));
    await aiConfigsRepository.put(config({ id: "scoped", worldId: "world-x", updatedAt: 3 }));
    expect((await resolveAiConfigForWorld("world-y"))?.id).toBe("global-new");
    expect(activeGlobalConfigId()).toBe("global-new");
    expect((await resolveAiConfigForWorld("world-x"))?.id).toBe("scoped");
    await aiConfigsRepository.delete("global-new");
    expect(await resolveAiConfigForWorld("world-y")).toBeNull();
  });

  it("兼容旧版错误保存的缓存能力字符串", () => {
    expect(normalizeAiConfig(config({ cacheConfig: { supportsCaching: "true" as never } })).cacheConfig.supportsCaching).toBe(true);
    expect(normalizeAiConfig(config({ cacheConfig: { supportsCaching: "false" as never } })).cacheConfig.supportsCaching).toBe(false);
  });

  it("require 版本：缺配置或缺密钥都给出可执行提示", async () => {
    await expect(requireAiConfigForWorld("world-none")).rejects.toThrow(/尚未配置 AI 模型/);

    await aiConfigsRepository.put(config({ id: "cfg-memory-no-key" }));
    await expect(requireAiConfigForWorld("world-none")).rejects.toThrow(/没有可用密钥/);

    // 会话内存里补上密钥后即可用（这正是「仅内存」策略下的正常姿势）
    setMemoryKey("cfg-memory-no-key", "sk-session-12345678");
    expect((await requireAiConfigForWorld("world-none")).id).toBe("cfg-memory-no-key");
  });

  it("各任务独立覆盖思考强度，综合模式采用旁白与对白中更高的一档", () => {
    const cfg = config({
      reasoningEffort: "low",
      taskReasoningEffort: { narration: "medium", dialogue: "high", memory: "provider-default" },
    });
    expect(reasoningEffortForTask(cfg, "narration")).toBe("medium");
    expect(reasoningEffortForTask(cfg, "dialogue")).toBe("high");
    expect(reasoningEffortForTask(cfg, "memory")).toBeUndefined();
    expect(reasoningEffortForCombined(cfg)).toBe("high");
  });

  it("按任务选择模型并兼容旧配置；空模型覆盖会回退通用模型", () => {
    const cfg = normalizeAiConfig(config({ taskModels: { dialogue: " dialogue-fast ", memory: "  " } }));
    expect(modelNameForTask(cfg, "dialogue")).toBe("dialogue-fast");
    expect(modelNameForTask(cfg, "memory")).toBe("gpt-test");
    expect(modelNameForTask(cfg, "npcAgency")).toBe("gpt-test");
    expect(cfg.taskModels).toEqual({ dialogue: "dialogue-fast" });
    expect(modelNameForTask(normalizeAiConfig(config()), "narration")).toBe("gpt-test");
  });

  it("任务输出额度可高于或低于通用额度，旧配置保持原来的通用值", () => {
    const oldConfig = normalizeAiConfig(config());
    expect(maxOutputTokensForTask(oldConfig, "dialogue")).toBe(2000);
    expect(maxOutputTokensForTask(oldConfig, "worldGen")).toBe(4000);
    const cfg = config({ taskMaxOutputTokens: { narration: 12000, dialogue: 5000, interaction: 500, worldGen: 1500 } });
    expect(maxOutputTokensForTask(cfg, "narration")).toBe(12000);
    expect(maxOutputTokensForTask(cfg, "dialogue")).toBe(5000);
    expect(maxOutputTokensForTask(cfg, "interaction")).toBe(500);
    expect(maxOutputTokensForTask(cfg, "worldGen")).toBe(1500);
    expect(maxOutputTokensForTask(cfg, "trade")).toBe(2000);
    expect(maxOutputTokensForCombined(cfg)).toBe(12000);
  });

  it("读取配置时忽略无效或不支持的任务额度，运行时也安全回退", () => {
    const cfg = config({ taskMaxOutputTokens: { narration: -1, dialogue: 1.5, interaction: Infinity, memory: 9000, embedding: 1000 } as AiConfig["taskMaxOutputTokens"] });
    expect(normalizeAiConfig(cfg).taskMaxOutputTokens).toEqual({ memory: 9000 });
    expect(maxOutputTokensForTask(cfg, "dialogue")).toBe(2000);
    expect(maxOutputTokensForTask(config({ maxOutputTokens: NaN }), "npcAgency")).toBe(2000);
  });
});
