// @vitest-environment happy-dom
import { describe, expect, it, beforeEach } from "vitest";
import { setActivePinia, createPinia } from "pinia";
import { useAiConfigStore } from "@/app/stores/ai-config";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";

describe("ai-config store", () => {
  beforeEach(async () => {
    setActivePinia(createPinia());
    await resetDatabase();
  });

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
});
