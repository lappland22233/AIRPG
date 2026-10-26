import { describe, expect, it, vi } from "vitest";
import { SseParser, extractDeltaFromChunk, extractFromCompletion, normalizeUsage } from "@/modules/ai/sse-parser";
import { classifyHttpStatus, isRetryable, sanitizeErrorMessage, errorMessage } from "@/modules/ai/error-classifier";

describe("SseParser", () => {
  it("增量解析 data 行（跨 chunk 边界）", () => {
    const parser = new SseParser();
    expect(parser.feed("data: {\"a\":1}\n\ndata: [DO")).toEqual([{ data: '{"a":1}' }]);
    expect(parser.feed("NE]\n\n")).toEqual([{ data: "[DONE]" }]);
  });

  it("flush 处理尾部残余", () => {
    const parser = new SseParser();
    parser.feed("data: {\"x\":1}");
    expect(parser.flush()).toEqual([{ data: '{"x":1}' }]);
  });

  it("忽略注释与非 data 字段", () => {
    const parser = new SseParser();
    expect(parser.feed(": keep-alive\n\nevent: ping\n\n")).toEqual([]);
  });
});

describe("OpenAI 响应提取", () => {
  it("提取流式增量", () => {
    expect(extractDeltaFromChunk('{"choices":[{"delta":{"content":"你好"}}]}')).toEqual({ delta: "你好", done: false, usage: undefined });
    expect(extractDeltaFromChunk("[DONE]")).toEqual({ delta: "", done: true });
    expect(extractDeltaFromChunk('{"choices":[{"delta":{"content":"尾"},"finish_reason":"stop"}]}').done).toBe(false);
  });

  it("finish_reason 不结束传输，后续 usage 仍能读取", () => {
    const finalContent = extractDeltaFromChunk('{"choices":[{"delta":{},"finish_reason":"stop"}]}');
    expect(finalContent).toMatchObject({ done: false, finishReason: "stop" });
    expect(extractDeltaFromChunk('{"choices":[],"usage":{"prompt_tokens":100}}').usage).toEqual({ prompt_tokens: 100 });
  });

  it("提取非流式内容", () => {
    const result = extractFromCompletion({ choices: [{ message: { content: "完整文本" } }], usage: { prompt_tokens: 10 } });
    expect(result.content).toBe("完整文本");
    expect(result.usage).toBeDefined();
  });

  it("用量归一化：缓存字段缺失时为 undefined（未知）", () => {
    const usage = normalizeUsage({ prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 80 } });
    expect(usage.promptTokens).toBe(100);
    expect(usage.completionTokens).toBe(50);
    expect(usage.cachedReadTokens).toBe(80);
    expect(usage.cachedWriteTokens).toBeUndefined();
    const empty = normalizeUsage({});
    expect(empty.promptTokens).toBeUndefined();
  });
});

describe("错误分类", () => {
  it("HTTP 状态码映射", () => {
    expect(classifyHttpStatus(401)).toBe("http_401");
    expect(classifyHttpStatus(429)).toBe("http_429");
    expect(classifyHttpStatus(503)).toBe("http_5xx");
    expect(classifyHttpStatus(418)).toBe("unknown");
  });

  it("可重试判定", () => {
    expect(isRetryable("timeout")).toBe(true);
    expect(isRetryable("http_429")).toBe(true);
    expect(isRetryable("http_401")).toBe(false);
    expect(isRetryable("schema_violation")).toBe(false);
  });

  it("错误信息脱敏（白名单化：不回显原文，密钥不泄露）", () => {
    const key = "sk-test1234567890abcdef";
    const sanitized = sanitizeErrorMessage(`请求失败：Authorization: Bearer ${key}`, key);
    expect(sanitized).not.toContain(key);
    expect(sanitized).not.toContain("请求失败");
    expect(sanitized).toContain("脱敏白名单");
    expect(sanitized).toContain("疑似密钥片段");
    // 状态码属于可安全披露的信息
    expect(sanitizeErrorMessage("HTTP 401 unauthorized", key)).toContain("HTTP 401");
  });

  it("CORS 有明确提示", () => {
    expect(errorMessage("cors")).toContain("CORS");
  });
});
