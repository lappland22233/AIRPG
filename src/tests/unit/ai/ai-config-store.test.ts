// @vitest-environment happy-dom
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useAiConfigStore } from "@/app/stores/ai-config";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";

describe("ai-config store", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    await resetDatabase();
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it("保存配置后密钥以内存策略生效并可掩码显示", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    draft.modelName = "gpt-store-test";
    await store.saveConfig(draft, "sk-store-key-123456", false);

    const saved = store.getConfig(draft.id)!;
    expect(saved.apiKeyStorage).toBe("memory");
    expect(saved.apiKey).toBeUndefined();
    expect(store.effectiveKey(saved)).toBe("sk-store-key-123456");
    expect(store.keyDisplay(saved)).toBe("sk-s…3456");
  });

  it("任务额度保存后重新加载，并拒绝无效数值", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    expect(draft.maxOutputTokens).toBe(8192);
    draft.taskMaxOutputTokens = { dialogue: 10000, interaction: 12000 };
    draft.agentConfig = { maxRequests: 25, maxStepsPerAgent: 8, maxTotalTokens: 128000 };
    draft.dialogueMaxSpeakers = 5;
    draft.dialogueMaxCharacters = 600;
    await store.saveConfig(draft);
    await store.loadConfigs();
    expect(store.getConfig(draft.id)?.taskMaxOutputTokens).toEqual({ dialogue: 10000, interaction: 12000 });
    expect(store.getConfig(draft.id)?.agentConfig).toEqual({ maxRequests: 25, maxStepsPerAgent: 8, maxTotalTokens: 128000 });
    expect(store.getConfig(draft.id)).toMatchObject({ dialogueMaxSpeakers: 5, dialogueMaxCharacters: 600 });

    await expect(store.saveConfig({ ...draft, maxOutputTokens: 0 })).rejects.toThrow(/通用输出 Token 上限/);
    await expect(store.saveConfig({ ...draft, taskMaxOutputTokens: { dialogue: 1.5 } })).rejects.toThrow(/任务输出 Token 上限/);
    await expect(store.saveConfig({ ...draft, agentConfig: { maxRequests: 0 } })).rejects.toThrow(/Agent 回合额度/);
    await expect(store.saveConfig({ ...draft, dialogueMaxCharacters: 2001 })).rejects.toThrow(/对白人数/);
    await expect(store.saveConfig({ ...draft, agentConfig: { maxDurationMs: 2147483648 } })).rejects.toThrow(/Agent 回合额度/);
    expect(store.getConfig(draft.id)?.taskMaxOutputTokens?.dialogue).toBe(10000);
  });

  it("本地保存策略：密钥只写 IndexedDB（不落 localStorage），删除配置即清除（P1-7）", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft, "sk-local-key-abcdef", true);
    const saved = store.getConfig(draft.id)!;
    expect(saved.apiKeyStorage).toBe("local");
    expect(saved.apiKey).toBe("sk-local-key-abcdef");
    expect(store.effectiveKey(saved)).toBe("sk-local-key-abcdef");
    // 双写已消除：localStorage 不再有任何密钥副本
    expect(localStorage.getItem(`worldloom:ai-key:${draft.id}`)).toBeNull();
    expect(Object.keys(localStorage).filter((k) => k.startsWith("worldloom:ai-key:"))).toHaveLength(0);

    await store.deleteConfig(draft.id);
    const { aiConfigsRepository } = await import("@/db/repositories/ai-configs-repository");
    expect(await aiConfigsRepository.get(draft.id)).toBeUndefined();
  });

  it("桌面本地加密保存后可立即使用，磁盘只保留密文", async () => {
    const encryptSecret = vi.fn().mockResolvedValue("native-ciphertext");
    vi.stubGlobal("window", { electronAPI: { encryptSecret } });
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft, "plain-session-key", true);

    const saved = store.getConfig(draft.id)!;
    expect(saved.apiKey).toBe("enc:native-ciphertext");
    expect(store.effectiveKey(saved)).toBe("plain-session-key");
    const { aiConfigsRepository } = await import("@/db/repositories/ai-configs-repository");
    expect((await aiConfigsRepository.get(draft.id))?.apiKey).toBe("enc:native-ciphertext");
    expect(encryptSecret).toHaveBeenCalledWith("plain-session-key");
  });

  it("系统加密不可用时拒绝本地保存，保留既有会话策略", async () => {
    const encryptSecret = vi.fn().mockResolvedValue(null);
    vi.stubGlobal("window", { electronAPI: { encryptSecret } });
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft, "session-key", false);
    await expect(store.saveConfig(draft, "new-key", true)).rejects.toThrow(/无法加密保存/);

    const { aiConfigsRepository } = await import("@/db/repositories/ai-configs-repository");
    const saved = (await aiConfigsRepository.get(draft.id))!;
    expect(saved.apiKeyStorage).toBe("memory");
    expect(saved.apiKey).toBeUndefined();
    expect(store.effectiveKey(saved)).toBe("session-key");
  });

  it("在系统暂时无法解密时保留旧密文，允许编辑其它字段", async () => {
    const encryptSecret = vi.fn().mockResolvedValue(null);
    const decryptSecret = vi.fn().mockResolvedValue(null);
    vi.stubGlobal("window", { electronAPI: { encryptSecret, decryptSecret } });
    const store = useAiConfigStore();
    const draft = { ...store.createDraft(), apiKeyStorage: "local" as const, apiKey: "enc:existing" };
    const { aiConfigsRepository } = await import("@/db/repositories/ai-configs-repository");
    await aiConfigsRepository.put(draft);
    await store.saveConfig({ ...draft, modelName: "updated-model" }, undefined, true);
    expect((await aiConfigsRepository.get(draft.id))?.apiKey).toBe("enc:existing");
    expect(encryptSecret).not.toHaveBeenCalled();
    await expect(store.saveConfig(draft, undefined, false)).rejects.toThrow(/无法读取保存/);
  });

  it("编辑配置留空密钥时保留本地密钥", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft, "sk-preserve-local-123", true);

    const edited = { ...store.getConfig(draft.id)!, modelName: "changed-model" };
    await store.saveConfig(edited, undefined, true);

    expect(store.effectiveKey(store.getConfig(draft.id)!)).toBe("sk-preserve-local-123");
  });

  it("从本地切到会话内存时，留空密钥也保留现有值", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft, "sk-preserve-memory-123", true);

    await store.saveConfig({ ...store.getConfig(draft.id)!, modelName: "changed-model" }, undefined, false);
    const saved = store.getConfig(draft.id)!;
    expect(saved.apiKeyStorage).toBe("memory");
    expect(saved.apiKey).toBeUndefined();
    expect(store.effectiveKey(saved)).toBe("sk-preserve-memory-123");
  });

  it("P1-7 遗留明文键清理：clearLegacyLocalKeys 清空旧前缀", async () => {
    const { clearLegacyLocalKeys } = await import("@/modules/ai/secure-config");
    localStorage.setItem("worldloom:ai-key:legacy-1", "sk-legacy-plain");
    localStorage.setItem("worldloom:tutorial:w1", "{}");
    expect(clearLegacyLocalKeys()).toBe(1);
    expect(localStorage.getItem("worldloom:ai-key:legacy-1")).toBeNull();
    // 非密钥键不受影响
    expect(localStorage.getItem("worldloom:tutorial:w1")).toBe("{}");
  });

  it("连接测试：未设置密钥时明确失败", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    const result = await store.testConnection(draft);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("API Key");
  });

  it("校验供应商、模型、URL、超时及数值，错误配置不写入", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    for (const [override, message] of [
      [{ providerName: "missing" }, /适配器未注册/],
      [{ modelName: " " }, /模型名称/],
      [{ apiBaseUrl: "javascript:alert(1)" }, /API Base URL/],
      [{ apiBaseUrl: "https://user:pass@example.test/v1" }, /API Base URL/],
      [{ apiBaseUrl: "https://example.test/v1?key=secret" }, /API Base URL/],
      [{ requestTimeoutMs: 0 }, /请求超时/],
      [{ requestTimeoutMs: 2147483648 }, /请求超时/],
      [{ temperature: 3 }, /Temperature/],
      [{ topP: NaN }, /Top P/],
      [{ modelProfile: { ...draft.modelProfile, contextWindow: -1 } }, /上下文窗口/],
    ] as const) {
      await expect(store.saveConfig({ ...draft, ...override })).rejects.toThrow(message);
    }
    expect(store.configs).toHaveLength(0);
  });

  it("保存时更新修改时间并规范化地址和模型", async () => {
    const store = useAiConfigStore();
    const draft = { ...store.createDraft(), updatedAt: 1, apiBaseUrl: "https://example.test/v1/", modelName: " model " };
    await store.saveConfig(draft);
    expect(store.getConfig(draft.id)).toMatchObject({ apiBaseUrl: "https://example.test/v1", modelName: "model" });
    expect(store.getConfig(draft.id)!.updatedAt).toBeGreaterThan(1);
  });

  it("连接测试携带自定义头与额外参数，并说明测试范围", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    draft.customHeaders = { "X-Test": "header" };
    draft.extraParams = { custom_option: "enabled" };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await store.testConnection(draft, "sk-test");
    expect(result.ok).toBe(true);
    expect(result.message).toContain("基础非流式聊天");
    expect(result.message).toContain("未测试流式");
    const [, init] = fetchMock.mock.calls[0];
    expect(init.headers).toMatchObject({ "X-Test": "header", Authorization: "Bearer sk-test" });
    expect(JSON.parse(init.body)).toMatchObject({ custom_option: "enabled", stream: false });
  });

  it("未注册的适配器不会静默回退到兼容接口", async () => {
    const { createAdapter } = await import("@/modules/ai/providers/adapter-registry");
    const draft = { ...useAiConfigStore().createDraft(), providerName: "missing" };
    expect(() => createAdapter(draft)).toThrow(/未注册/);
    expect((await useAiConfigStore().testConnection(draft, "key")).message).toContain("未注册");
  });

  it("回合 Token 预算不高于单次输出上限时拒绝保存，并指出具体任务", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    // 默认旁白输出上限 8192，预算 4000 必然在预扣阶段失败。
    await expect(store.saveConfig({ ...draft, agentConfig: { maxTotalTokens: 4000 } }))
      .rejects.toThrow(/Token 预算.*旁白 8192/);
    expect(store.getConfig(draft.id)).toBeUndefined();

    await store.saveConfig({ ...draft, agentConfig: { maxTotalTokens: 200000 } });
    expect(store.getConfig(draft.id)?.agentConfig?.maxTotalTokens).toBe(200000);
  });

  it("服务商 ID 首尾空白会被规范化：保存与连接测试都不再误报未注册", async () => {
    const store = useAiConfigStore();
    const draft = { ...store.createDraft(), providerName: "  openai-compatible  " };
    await store.saveConfig(draft, "sk-trim-key");
    expect(store.getConfig(draft.id)!.providerName).toBe("openai-compatible");

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: "pong" } }] }), {
      status: 200, headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await store.testConnection({ ...store.createDraft(), providerName: " openai-compatible\t" }, "sk-trim-key");
    expect(result.message).not.toContain("未注册");
    expect(result.ok).toBe(true);
  });

  it("旧记录缺少服务商 ID 时回退默认适配器，未知 ID 保持原样", async () => {
    const { normalizeAiConfig } = await import("@/modules/ai/ai-config-resolver");
    const draft = useAiConfigStore().createDraft();
    expect(normalizeAiConfig({ ...draft, providerName: "   " }).providerName).toBe("openai-compatible");
    expect(normalizeAiConfig({ ...draft, providerName: "plugin-adapter" }).providerName).toBe("plugin-adapter");
  });

  it("删除当前配置会清除持久化选择", async () => {
    const { activeGlobalConfigId, setActiveGlobalConfigId } = await import("@/modules/ai/ai-config-resolver");
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft);
    setActiveGlobalConfigId(draft.id);
    await store.deleteConfig(draft.id);
    expect(activeGlobalConfigId()).toBeNull();
  });
});
