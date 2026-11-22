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
    await service.load("w1", "w1:main");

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

  it("切换世界后，迟到的向量结果只持久化，不污染当前索引", async () => {
    const service = new MemoryService();
    const oldWorldMemory = memory("m-old-world", "old world secret");
    const currentWorldMemory = {
      ...memory("m-current-world", "current world fact"),
      worldId: "w2",
      timelineId: "w2:main",
    };
    await memoriesRepository.putMany([oldWorldMemory, currentWorldMemory]);
    await service.load("w1", "w1:main");

    let resolveFetch!: (response: Response) => void;
    let markRequestStarted!: () => void;
    const requestStarted = new Promise<void>((resolve) => { markRequestStarted = resolve; });
    const pendingResponse = new Promise<Response>((resolve) => { resolveFetch = resolve; });
    vi.stubGlobal("fetch", vi.fn(async () => {
      markRequestStarted();
      return pendingResponse;
    }));

    const embedding = service.embedMemories(config, [oldWorldMemory]);
    await requestStarted;
    await service.load("w2", "w2:main");
    resolveFetch(new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), { status: 200 }));
    await embedding;

    expect((await memoriesRepository.get(oldWorldMemory.id))?.embeddingModelName).toBe("embed-model");
    expect(service.index.all().map((item) => item.id)).toEqual([currentWorldMemory.id]);
  });

  it("同一次迟到的向量响应不会恢复删除记录，更新现存记忆时保留新的内容属性", async () => {
    const service = new MemoryService();
    const retained = memory("retained", "lighthouse");
    const removed = memory("removed", "harbor");
    await memoriesRepository.putMany([retained, removed]);
    await service.load("w1", "w1:main");
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const pending = service.embedMemories(config, [retained, removed]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await memoriesRepository.delete(removed.id);
    await memoriesRepository.put({ ...retained, status: "superseded", supersededBy: "new-memory", tags: ["new-tag"] });
    finish(new Response(JSON.stringify({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] })));

    expect(await pending).toBe(1);
    expect(await memoriesRepository.get(removed.id)).toBeUndefined();
    expect(await memoriesRepository.get(retained.id)).toMatchObject({
      status: "superseded", supersededBy: "new-memory", tags: ["new-tag"], embedding: [1, 0],
    });
  });

  it("回到事件起点时向量匹配也不能取回以后写入的记录", async () => {
    const service = new MemoryService();
    const later = { ...memory("future", "lighthouse"), sourceSeq: 1, embeddingModelName: "embed-model", embedding: [1, 0] };
    await memoriesRepository.put(later);
    await service.load("w1", "w1:main");
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);

    const query = { worldId: "w1", timelineId: "w1:main", entityIds: [], keywords: ["lighthouse"],
      questIds: [], locationIds: [], currentSeq: 0, currentWorldTime: 10, topK: 10 };
    expect((await service.searchWithEmbeddings(query, config)).hits).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("零向量与维度不匹配的记录保留关键词检索结果", async () => {
    const service = new MemoryService();
    await memoriesRepository.putMany([
      { ...memory("zero", "observatory zero"), embeddingModelName: "embed-model", embedding: [0, 0] },
      { ...memory("dimension", "observatory dimension"), embeddingModelName: "embed-model", embedding: [1, 0, 0] },
    ]);
    await service.load("w1", "w1:main");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }), { status: 200 })));
    const result = await service.searchWithEmbeddings({ worldId: "w1", timelineId: "w1:main", entityIds: [], keywords: ["observatory"], questIds: [], locationIds: [], currentSeq: 10, currentWorldTime: 10, topK: 10 }, config);
    expect(result.hits.map(hit => hit.memory.id).sort()).toEqual(["dimension", "zero"]);
  });
});
