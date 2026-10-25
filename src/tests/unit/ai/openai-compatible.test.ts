import { describe, expect, it, vi, afterEach } from "vitest";
import { OpenAICompatibleAdapter } from "@/modules/ai/providers/openai-compatible";
import { AiServiceError } from "@/types/ai";

const baseRequest = {
  model: "gpt-test",
  messages: [{ role: "user" as const, content: "你好" }],
  jsonMode: true,
  stream: false,
  apiKey: "sk-test-key",
  baseUrl: "https://api.example.com/v1",
  timeoutMs: 5000,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OpenAICompatibleAdapter", () => {
  it("非流式：返回内容与用量", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ choices: [{ message: { content: '{"narration":"好"}' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } })));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    const result = await adapter.chat(baseRequest);
    expect(result.content).toBe('{"narration":"好"}');
    expect(result.usage).toBeDefined();
  });

  it("发送 Authorization 头与 JSON 模式", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: "ok" } }] }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    await adapter.chat(baseRequest);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.example.com/v1/chat/completions");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-test-key");
    const body = JSON.parse(init.body as string);
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.stream).toBe(false);
  });

  it("设置思考强度时透传 reasoning_effort", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ choices: [{ message: { content: "ok" } }] }));
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    await adapter.chat({ ...baseRequest, reasoningEffort: "high" });
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.reasoning_effort).toBe("high");
  });

  it("HTTP 401 映射为 http_401 且不重试", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: { message: "invalid key" } }, 401)));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    await expect(adapter.chat(baseRequest)).rejects.toThrow(AiServiceError);
    await adapter.chat(baseRequest).catch((e: AiServiceError) => {
      expect(e.type).toBe("http_401");
      expect(e.retryable).toBe(false);
      expect(e.message).not.toContain("sk-test-key");
    });
  });

  it("流式：逐段产出增量文本", async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"海"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"雾"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"弥漫"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, { status: 200 })));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    const deltas: string[] = [];
    for await (const chunk of adapter.chatStream({ ...baseRequest, stream: true })) {
      if (chunk.delta) deltas.push(chunk.delta);
    }
    expect(deltas.join("")).toBe("海雾弥漫");
  });

  it("流式可取消（AbortSignal）", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn(async () => {
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    }));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    await expect(adapter.chat(baseRequest, controller.signal)).rejects.toThrow(/取消/);
  });

  it("超时：fetch 不 resolve 时按超时时间中止", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")));
    })));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    await expect(adapter.chat({ ...baseRequest, timeoutMs: 50 })).rejects.toThrow(/超时/);
  });

  it("空内容响应报错", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ choices: [{ message: { content: "" } }] })));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: baseRequest.baseUrl, apiKey: baseRequest.apiKey });
    await expect(adapter.chat(baseRequest)).rejects.toThrow(/空内容/);
  });
});
