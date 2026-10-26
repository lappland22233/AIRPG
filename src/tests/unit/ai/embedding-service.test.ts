import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmbeddings } from "@/modules/ai/embedding-service";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { AiConfig } from "@/types";

const config: AiConfig = {
  id: "cfg-embeddings",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.test/v1",
  apiKey: "sk-local-only",
  apiKeyStorage: "local",
  modelName: "chat-model",
  taskModels: { embedding: "embed-model" },
  requestTimeoutMs: 5000,
  maxOutputTokens: 1000,
  temperature: 0.2,
  topP: 1,
  streaming: false,
  jsonMode: true,
  customHeaders: {},
  extraParams: {},
  modelProfile: { id: "p", providerId: "openai-compatible", modelName: "chat-model", supportsJsonMode: true, supportsPromptCaching: false, supportsStreaming: false, currency: "USD" },
  cacheConfig: { supportsCaching: false },
  createdAt: 0,
  updatedAt: 0,
};

describe("OpenAI 兼容 embeddings", () => {
  beforeEach(async () => { await resetDatabase(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("使用任务模型和配置密钥，并验证向量条目与维度", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      data: [{ embedding: [0.1, 0.2] }, { embedding: [0.3, 0.4] }],
      usage: { prompt_tokens: 12 },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await createEmbeddings({ config, texts: ["first memory", "second memory"], worldId: "w1", timelineId: "w1:main" });
    const request = fetchMock.mock.calls[0][1]!;
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://api.example.test/v1/embeddings");
    expect(new Headers(request.headers).get("Authorization")).toBe("Bearer sk-local-only");
    expect(JSON.parse(String(request.body))).toMatchObject({ model: "embed-model", input: ["first memory", "second memory"] });
    expect(result).toEqual({ vectors: [[0.1, 0.2], [0.3, 0.4]], modelName: "embed-model", usage: { promptTokens: 12 } });
  });

  it("拒绝维度不一致与超额输入", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [
      { embedding: [1, 0] }, { embedding: [0, 1, 2] },
    ] }), { status: 200 })));
    await expect(createEmbeddings({ config, texts: ["a", "b"], worldId: "w1", timelineId: "w1:main" })).rejects.toThrow(/维度不匹配/);
    await expect(createEmbeddings({ config, texts: [""], worldId: "w1", timelineId: "w1:main" })).rejects.toThrow(/输入为空/);
  });
});
