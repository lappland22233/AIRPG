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

  it("本地保存策略：密钥写入 localStorage 并可清除", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    await store.saveConfig(draft, "sk-local-key-abcdef", true);
    const saved = store.getConfig(draft.id)!;
    expect(saved.apiKeyStorage).toBe("local");
    expect(saved.apiKey).toBe("sk-local-key-abcdef");
    expect(store.effectiveKey(saved)).toBe("sk-local-key-abcdef");
    await store.deleteConfig(draft.id);
    expect(localStorage.getItem(`lappland:ai-key:${draft.id}`)).toBeNull();
  });

  it("连接测试：未设置密钥时明确失败", async () => {
    const store = useAiConfigStore();
    const draft = store.createDraft();
    const result = await store.testConnection(draft);
    expect(result.ok).toBe(false);
    expect(result.message).toContain("API Key");
  });
});
