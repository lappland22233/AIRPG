import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryService } from "@/modules/memory/memory-service";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, MemoryRecord } from "@/types";

const config: AiConfig = {
  id: "cfg-semantic",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.test/v1",
  apiKeyStorage: "memory",
  modelName: "chat-model",
  taskModels: { embedding: "embed-model" },
  aiEmbeddings: true,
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

function memory(id: string, content: string): MemoryRecord {
  return {
    id, worldId: "w1", timelineId: "w1:main", category: "history", subjectIds: [], relatedEntityIds: [], content,
    sourceEventIds: [`event-${id}`], confidence: 1, importance: 0.5, importanceLevel: "A", factKind: "certain",
    createdAt: 1, validFrom: 1, status: "active", tags: [],
  };
}

describe("记忆语义向量", () => {
  beforeEach(async () => { await resetDatabase(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("新记忆向量化后可补回关键词未命中的语义相关记录", async () => {
    const service = new MemoryService();
    const lighthouse = memory("m-lighthouse", "haunted lighthouse by the north bay");
    const caravan = memory("m-caravan", "desert caravan crossed the salt road");
    await memoriesRepository.putMany([lighthouse, caravan]);
    service.index.loadAll([lighthouse, caravan]);

    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { input: string[] };
      const vectors = body.input.map((text) => text.includes("haunted lighthouse") || text.includes("observatory") ? [1, 0] : [0, 1]);
      return new Response(JSON.stringify({ data: vectors.map((embedding) => ({ embedding })) }), { status: 200 });
    }));

    expect(await service.embedMemories(config, [lighthouse, caravan])).toBe(2);
    const result = await service.searchWithEmbeddings({
      worldId: "w1", timelineId: "w1:main", entityIds: [], keywords: ["observatory"], questIds: [], locationIds: [], currentSeq: 10, topK: 1,
    }, config, "turn-1");
    expect(result.hits[0].memory.id).toBe("m-lighthouse");
    expect(result.hits[0].breakdown.semanticRelevance).toBeCloseTo(1);
  });
});
