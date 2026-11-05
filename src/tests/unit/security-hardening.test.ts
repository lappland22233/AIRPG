/**
 * 阶段二安全加固单元测试：
 * - 脱敏数组递归（sanitizePluginDataForExport）
 * - TextEncoder 真实字节数（pluginDataSize）
 * - enable 并发锁
 * - stripSecrets 白名单
 * - error-classifier AIza 等前缀检测
 * - world-templates 内置优先
 */

import { describe, expect, it, vi, beforeEach } from "vitest";
import { sanitizePluginDataForExport, SENSITIVE_KEY_SUBSTRING_PATTERN } from "@/modules/plugin/plugin-migration";
import { pluginDataSize, PLUGIN_DATA_LIMITS } from "@/modules/plugin/storage-limits";
import { stripSecrets, isEncryptedKey, resolveApiKey, setMemoryKey, clearMemoryKey } from "@/modules/ai/secure-config";
import { sanitizeErrorMessage } from "@/modules/ai/error-classifier";
import { findTemplate, BUILTIN_TEMPLATES, registerWorldTemplate, unregisterWorldTemplate } from "@/modules/world/world-templates";
import type { AiConfig } from "@/types";

// ─── sanitizePluginDataForExport 数组递归 ───
describe("sanitizePluginDataForExport 数组递归脱敏", () => {
  it("递归处理数组中的对象元素", () => {
    const input = {
      items: [
        { name: "safe", token: "secret-123" },
        { name: "also-safe", password: "hunter2" },
      ],
    };
    const result = sanitizePluginDataForExport(input);
    expect(result.items).toEqual([
      { name: "safe", token: "[REDACTED]" },
      { name: "also-safe", password: "[REDACTED]" },
    ]);
  });

  it("递归处理嵌套数组", () => {
    const input = {
      matrix: [
        [{ apiKey: "sk-123", value: 1 }],
        [{ credential: "cred", value: 2 }],
      ],
    };
    const result = sanitizePluginDataForExport(input);
    expect(result.matrix).toEqual([
      [{ apiKey: "[REDACTED]", value: 1 }],
      [{ credential: "[REDACTED]", value: 2 }],
    ]);
  });

  it("数组中的原始值保持不变", () => {
    const input = { tags: ["hello", 42, null, true] };
    const result = sanitizePluginDataForExport(input);
    expect(result.tags).toEqual(["hello", 42, null, true]);
  });

  it("顶层敏感键仍被脱敏", () => {
    const input = { authorization: "Bearer xyz", data: [{ secret: "s" }] };
    const result = sanitizePluginDataForExport(input);
    expect(result.authorization).toBe("[REDACTED]");
    expect(result.data).toEqual([{ secret: "[REDACTED]" }]);
  });
});

// ─── SENSITIVE_KEY_SUBSTRING_PATTERN 补充 ───
describe("SENSITIVE_KEY_SUBSTRING_PATTERN 覆盖 auth/bearer/authorization", () => {
  it("匹配含 auth 的键", () => {
    expect(SENSITIVE_KEY_SUBSTRING_PATTERN.test("userAuthToken")).toBe(true);
    expect(SENSITIVE_KEY_SUBSTRING_PATTERN.test("auth")).toBe(true);
  });
  it("匹配含 bearer 的键", () => {
    expect(SENSITIVE_KEY_SUBSTRING_PATTERN.test("bearerToken")).toBe(true);
  });
  it("匹配含 authorization 的键", () => {
    expect(SENSITIVE_KEY_SUBSTRING_PATTERN.test("authorizationHeader")).toBe(true);
  });
  it("不匹配普通键", () => {
    expect(SENSITIVE_KEY_SUBSTRING_PATTERN.test("playerName")).toBe(false);
    expect(SENSITIVE_KEY_SUBSTRING_PATTERN.test("worldId")).toBe(false);
  });
});

// ─── pluginDataSize TextEncoder 真实字节数 ───
describe("pluginDataSize 使用 TextEncoder 计算真实字节数", () => {
  it("ASCII 字符串字节数等于字符数", () => {
    // JSON.stringify("hello") = '"hello"' → 7 bytes
    expect(pluginDataSize("hello")).toBe(7);
  });

  it("多字节字符（中文）字节数大于字符数", () => {
    // JSON.stringify("你好") = '"你好"' → 每个中文字符 3 字节 UTF-8 + 2 引号 = 8
    const size = pluginDataSize("你好");
    expect(size).toBe(8); // 2 quotes (1 byte each) + 2 chars (3 bytes each) = 8
    expect(size).toBeGreaterThan(JSON.stringify("你好").length);
  });

  it("null 值返回 4 字节", () => {
    // JSON.stringify(null) = "null" → 4 bytes
    expect(pluginDataSize(null)).toBe(4);
  });

  it("undefined 值返回 4 字节（序列化为 null）", () => {
    expect(pluginDataSize(undefined)).toBe(4);
  });

  it("对象字节数正确", () => {
    const obj = { a: 1 };
    // JSON.stringify({a:1}) = '{"a":1}' → 7 bytes
    expect(pluginDataSize(obj)).toBe(7);
  });

  it("限制值仍为 64KB", () => {
    expect(PLUGIN_DATA_LIMITS.maxValueBytes).toBe(64 * 1024);
  });
});

// ─── stripSecrets 白名单 ───
describe("stripSecrets 白名单模式", () => {
  const makeConfig = (headers: Record<string, string>): AiConfig => ({
    id: "cfg-test",
    providerName: "openai-compatible",
    apiBaseUrl: "https://api.example.com/v1",
    apiKeyStorage: "local",
    apiKey: "sk-secret-key-12345",
    modelName: "gpt-4",
    requestTimeoutMs: 30000,
    maxOutputTokens: 4096,
    temperature: 0.7,
    topP: 0.9,
    streaming: true,
    jsonMode: true,
    customHeaders: headers,
    extraParams: {},
    modelProfile: { id: "p", providerId: "p", modelName: "m", supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD" },
    cacheConfig: { supportsCaching: "unknown" },
    createdAt: 0,
    updatedAt: 0,
  });

  it("保留白名单内的安全头", () => {
    const config = makeConfig({ "Content-Type": "application/json", Accept: "application/json", "Accept-Language": "zh-CN" });
    const result = stripSecrets(config);
    expect(result.customHeaders["Content-Type"]).toBe("application/json");
    expect(result.customHeaders.Accept).toBe("application/json");
    expect(result.customHeaders["Accept-Language"]).toBe("zh-CN");
  });

  it("剔除非白名单头（包括自定义头和敏感头）", () => {
    const config = makeConfig({
      Authorization: "Bearer sk-xxx",
      "X-Api-Key": "key-123",
      "X-Custom-Header": "custom-value",
      "Content-Type": "application/json",
    });
    const result = stripSecrets(config);
    expect(result.customHeaders.Authorization).toBeUndefined();
    expect(result.customHeaders["X-Api-Key"]).toBeUndefined();
    expect(result.customHeaders["X-Custom-Header"]).toBeUndefined();
    expect(result.customHeaders["Content-Type"]).toBe("application/json");
  });

  it("始终剔除 apiKey 字段", () => {
    const config = makeConfig({});
    const result = stripSecrets(config);
    expect(result.apiKey).toBeUndefined();
  });

  it("白名单匹配不区分大小写", () => {
    const config = makeConfig({ "content-type": "text/plain", "ACCEPT": "*/*" });
    const result = stripSecrets(config);
    expect(result.customHeaders["content-type"]).toBe("text/plain");
    expect(result.customHeaders["ACCEPT"]).toBe("*/*");
  });
});

// ─── error-classifier AIza 等前缀检测 ───
describe("sanitizeErrorMessage 检测多种密钥前缀", () => {
  it("检测 AIza 前缀（Google API Key）", () => {
    const msg = "Invalid key: AIzaSyA1234567890abcdefghijklmnopqrstuv";
    const result = sanitizeErrorMessage(msg);
    expect(result).toContain("疑似密钥片段");
  });

  it("检测 sk- 前缀（OpenAI）", () => {
    const msg = "Error with key sk-abcdefghijklmnop1234";
    const result = sanitizeErrorMessage(msg);
    expect(result).toContain("疑似密钥片段");
  });

  it("检测 ghp_ 前缀（GitHub PAT）", () => {
    const msg = "Token ghp_abcdefghijklmnopqrstuvwxyz1234 is invalid";
    const result = sanitizeErrorMessage(msg);
    expect(result).toContain("疑似密钥片段");
  });

  it("检测 xox 前缀（Slack）", () => {
    const msg = "Invalid xoxb-123456789012-abcdefgh";
    const result = sanitizeErrorMessage(msg);
    expect(result).toContain("疑似密钥片段");
  });

  it("普通错误不触发密钥检测", () => {
    const msg = "Connection timeout after 30000ms";
    const result = sanitizeErrorMessage(msg);
    expect(result).not.toContain("疑似密钥片段");
  });

  it("提取 HTTP 状态码", () => {
    const msg = "Request failed with status 429";
    const result = sanitizeErrorMessage(msg);
    expect(result).toContain("HTTP 429");
  });
});

// ─── world-templates 内置优先 ───
describe("findTemplate 内置优先", () => {
  it("内置模板优先于同 ID 插件模板", () => {
    const builtinId = BUILTIN_TEMPLATES[0].id;
    // 注册一个同 ID 的插件模板
    registerWorldTemplate({ ...BUILTIN_TEMPLATES[0], name: "Plugin Override" } as never);
    const found = findTemplate(builtinId);
    expect(found?.name).not.toBe("Plugin Override");
    expect(found?.id).toBe(builtinId);
    // 清理
    unregisterWorldTemplate(builtinId);
  });

  it("插件模板在内置不存在时可被找到", () => {
    const pluginTemplate = { id: "plugin-only-template", name: "Plugin Only" } as never;
    registerWorldTemplate(pluginTemplate);
    const found = findTemplate("plugin-only-template");
    expect(found?.name).toBe("Plugin Only");
    unregisterWorldTemplate("plugin-only-template");
  });

  it("不存在的 ID 返回 undefined", () => {
    expect(findTemplate("nonexistent-template-xyz")).toBeUndefined();
  });
});

// ─── isEncryptedKey 标记检测 ───
describe("isEncryptedKey 加密标记检测", () => {
  it("enc: 前缀识别为加密", () => {
    expect(isEncryptedKey("enc:base64ciphertext")).toBe(true);
  });
  it("普通密钥不识别为加密", () => {
    expect(isEncryptedKey("sk-plaintext-key")).toBe(false);
  });
  it("undefined 不识别为加密", () => {
    expect(isEncryptedKey(undefined)).toBe(false);
  });
  it("空字符串不识别为加密", () => {
    expect(isEncryptedKey("")).toBe(false);
  });
});

// ─── resolveApiKey 加密密钥回退内存 ───
describe("resolveApiKey 加密密钥回退到内存", () => {
  beforeEach(() => {
    clearMemoryKey("cfg-enc-test");
  });

  it("加密密钥无内存回退时返回空", () => {
    const config = {
      id: "cfg-enc-test",
      apiKeyStorage: "local" as const,
      apiKey: "enc:encrypteddata",
    } as AiConfig;
    expect(resolveApiKey(config)).toBe("");
  });

  it("加密密钥有内存回退时返回内存值", () => {
    setMemoryKey("cfg-enc-test", "decrypted-plain");
    const config = {
      id: "cfg-enc-test",
      apiKeyStorage: "local" as const,
      apiKey: "enc:encrypteddata",
    } as AiConfig;
    expect(resolveApiKey(config)).toBe("decrypted-plain");
  });

  it("明文密钥直接返回", () => {
    const config = {
      id: "cfg-enc-test",
      apiKeyStorage: "local" as const,
      apiKey: "sk-plaintext",
    } as AiConfig;
    expect(resolveApiKey(config)).toBe("sk-plaintext");
  });
});
