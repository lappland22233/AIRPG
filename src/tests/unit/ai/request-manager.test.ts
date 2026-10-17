import { describe, expect, it, vi } from "vitest";
import { managedChat, dedupedChat, clearInFlightForTests } from "@/modules/ai/request-manager";
import { AiServiceError } from "@/types/ai";
import type { AdapterChatRequest, AdapterChatResult, AiProviderAdapter } from "@/types/ai";

const request: AdapterChatRequest = {
  model: "m",
  messages: [],
  jsonMode: false,
  stream: false,
  apiKey: "k",
  baseUrl: "https://x",
  timeoutMs: 1000,
};

function mockAdapter(behavior: () => Promise<AdapterChatResult>): AiProviderAdapter {
  return { id: "mock", chat: vi.fn(behavior) };
}

describe("request-manager", () => {
  it("可重试错误：指数退避后成功并记录重试次数", async () => {
    let calls = 0;
    const adapter = mockAdapter(async () => {
      calls += 1;
      if (calls < 3) throw new AiServiceError("http_429", "限流", 429, true);
      return { content: "成功" };
    });
    const result = await managedChat(adapter, request, undefined, { maxRetries: 3, baseDelayMs: 1 });
    expect(result.content).toBe("成功");
    expect(result.retryCount).toBe(2);
    expect(calls).toBe(3);
  });

  it("不可重试错误：立即抛出", async () => {
    const adapter = mockAdapter(async () => {
      throw new AiServiceError("http_401", "无效密钥", 401, false);
    });
    await expect(managedChat(adapter, request, undefined, { maxRetries: 3, baseDelayMs: 1 })).rejects.toThrow(/无效密钥/);
    expect(adapter.chat).toHaveBeenCalledTimes(1);
  });

  it("重试耗尽后抛出最后一次错误", async () => {
    const adapter = mockAdapter(async () => {
      throw new AiServiceError("http_5xx", "服务商错误", 503, true);
    });
    await expect(managedChat(adapter, request, undefined, { maxRetries: 2, baseDelayMs: 1 })).rejects.toThrow(/服务商错误/);
    expect(adapter.chat).toHaveBeenCalledTimes(3);
  });

  it("取消信号：立即中止不重试", async () => {
    const controller = new AbortController();
    controller.abort();
    const adapter = mockAdapter(async () => ({ content: "x" }));
    await expect(managedChat(adapter, request, controller.signal, { maxRetries: 3 })).rejects.toThrow(/取消/);
  });

  it("去重：相同 key 的并发请求共享一次调用", async () => {
    clearInFlightForTests();
    let calls = 0;
    const adapter = mockAdapter(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { content: "共享结果" };
    });
    const [a, b] = await Promise.all([
      dedupedChat(adapter, request, undefined, { dedupeKey: "same-key" }),
      dedupedChat(adapter, request, undefined, { dedupeKey: "same-key" }),
    ]);
    expect(calls).toBe(1);
    expect(a.content).toBe("共享结果");
    expect(b.content).toBe("共享结果");
  });

  it("不同 key 不去重", async () => {
    clearInFlightForTests();
    let calls = 0;
    const adapter = mockAdapter(async () => {
      calls += 1;
      return { content: "r" };
    });
    await Promise.all([
      dedupedChat(adapter, request, undefined, { dedupeKey: "k1" }),
      dedupedChat(adapter, request, undefined, { dedupeKey: "k2" }),
    ]);
    expect(calls).toBe(2);
  });
});
