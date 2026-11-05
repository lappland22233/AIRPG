import { describe, expect, it } from "vitest";
import { resolveApiKey, setMemoryKey, getMemoryKey, maskKey, stripSecrets } from "@/modules/ai/secure-config";
import type { AiConfig } from "@/types";

const config = (): AiConfig => ({
  id: "cfg-1",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.com/v1",
  apiKeyStorage: "memory",
  modelName: "m",
  requestTimeoutMs: 1000,
  maxOutputTokens: 100,
  temperature: 0.5,
  topP: 1,
  streaming: false,
  jsonMode: false,
  customHeaders: { Authorization: "Bearer sk-secret-value-123", "X-Custom": "ok" },
  extraParams: {},
  modelProfile: { id: "p", providerId: "p", modelName: "m", supportsJsonMode: false, supportsPromptCaching: "unknown", supportsStreaming: false, currency: "USD" },
  cacheConfig: { supportsCaching: "unknown" },
  createdAt: 0,
  updatedAt: 0,
});

describe("secure-config 密钥管理", () => {
  it("会话内存密钥存取", () => {
    setMemoryKey("cfg-1", "sk-memory-key");
    expect(getMemoryKey("cfg-1")).toBe("sk-memory-key");
    expect(resolveApiKey(config())).toBe("sk-memory-key");
  });

  it("未设置时返回空并掩码显示", () => {
    expect(maskKey("")).toBe("未设置");
    expect(maskKey("sk-e2e-test-key-123456")).toBe("sk-e…3456");
  });

  it("导出剔除密钥与非白名单头", () => {
    const withKey = { ...config(), apiKey: "sk-plain-key", customHeaders: { Authorization: "Bearer sk-secret-value-123", "X-Custom": "ok", "Content-Type": "application/json", Accept: "*/*" } };
    const stripped = stripSecrets(withKey);
    expect(stripped.apiKey).toBeUndefined();
    // 白名单模式：仅保留 content-type/accept 等已知安全头
    expect(stripped.customHeaders.Authorization).toBeUndefined();
    expect(stripped.customHeaders["X-Custom"]).toBeUndefined();
    expect(stripped.customHeaders["Content-Type"]).toBe("application/json");
    expect(stripped.customHeaders.Accept).toBe("*/*");
  });
});
