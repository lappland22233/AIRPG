import { describe, expect, it, vi, beforeEach } from "vitest";
import { batchEmbedMemories } from "@/modules/memory/memory-embedding-batch";
import type { AiConfig, MemoryRecord } from "@/types";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { createEmbeddings } from "@/modules/ai/embedding-service";

vi.mock("@/modules/ai/embedding-service", () => ({
  createEmbeddings: vi.fn(),
}));

vi.mock("@/db/repositories/memories-repository", () => ({
  memoriesRepository: {
    updateExisting: vi.fn(),
  },
}));

vi.mock("@/modules/memory/memory-service", () => ({
  memoryService: {
    index: {
      add: vi.fn(),
    },
    indexUpdateEmbedding: vi.fn(),
  },
}));

describe("memory-embedding-batch", () => {
  const mockConfig = {
    id: "cfg_1",
    providerName: "Test",
    apiKey: "test",
    apiBaseUrl: "https://api.test/v1",
    modelName: "test-model",
    temperature: 0.7,
    maxOutputTokens: 1000,
    requestTimeoutMs: 10000,
    apiKeyStorage: "memory",
    aiEmbeddings: true,
  } as unknown as AiConfig;

  const createDummyMemory = (id: string, modelName?: string, embedding?: number[]): MemoryRecord => ({
    id,
    worldId: "w1",
    timelineId: "w1:main",
    category: "general",
    confidence: 1,
    importance: 0.8,
    importanceLevel: "A",
    factKind: "certain",
    validFrom: 0,
    sourceEventIds: ["e1"],
    status: "active",
    content: `Memory content ${id}`,
    subjectIds: [],
    relatedEntityIds: [],
    tags: [],
    createdAt: 1000,
    embeddingModelName: modelName,
    embedding,
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("无待补算记忆时直接返回零处理", async () => {
    const memory = createDummyMemory("m1", "test-model", [0.1, 0.2]);
    const result = await batchEmbedMemories({
      memories: [memory],
      config: mockConfig,
    });

    expect(result.total).toBe(0);
    expect(result.succeeded).toBe(0);
    expect(createEmbeddings).not.toHaveBeenCalled();
  });

  it("批量补算缺失向量的记忆并报告进度", async () => {
    const memories = [
      createDummyMemory("m1"), // 缺失向量
      createDummyMemory("m2", "old-model", [0.1]), // 旧模型向量
    ];

    vi.mocked(createEmbeddings).mockResolvedValueOnce({
      vectors: [[0.5, 0.6], [0.7, 0.8]],
      modelName: "test-model",
      usage: {},
    });

    vi.mocked(memoriesRepository.updateExisting).mockImplementation(async (updates, patch) =>
      updates.flatMap((update) => {
        const memory = memories.find((m) => m.id === update.id);
        const next = memory && patch(memory, update);
        return next ? [next] : [];
      }),
    );

    const progressReports: number[] = [];
    const result = await batchEmbedMemories({
      memories,
      config: mockConfig,
      batchSize: 2,
      onProgress: (p) => progressReports.push(p.processed),
    });

    expect(result.total).toBe(2);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
    expect(progressReports).toEqual([2]);
    expect(memoriesRepository.updateExisting).toHaveBeenCalledTimes(1);
  });

  it("单批次失败时记录错误且不崩溃", async () => {
    const memories = [createDummyMemory("m1")];

    vi.mocked(createEmbeddings).mockRejectedValueOnce(new Error("API Timeout"));

    const result = await batchEmbedMemories({
      memories,
      config: mockConfig,
    });

    expect(result.total).toBe(1);
    expect(result.succeeded).toBe(0);
    expect(result.failed).toBe(1);
    expect(result.errors.length).toBe(1);
    expect(result.errors[0]).toContain("API Timeout");
  });

  it("支持用户取消信号中止后续批次", async () => {
    const memories = [
      createDummyMemory("m1"),
      createDummyMemory("m2"),
      createDummyMemory("m3"),
    ];

    const controller = new AbortController();
    controller.abort();

    const result = await batchEmbedMemories({
      memories,
      config: mockConfig,
      batchSize: 1,
      signal: controller.signal,
    });

    expect(result.errors[0]).toContain("用户中断");
    expect(createEmbeddings).not.toHaveBeenCalled();
  });
});

