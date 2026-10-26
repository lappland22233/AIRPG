import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryService } from "@/modules/memory/memory-service";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, GameEvent } from "@/types";

const config: AiConfig = {
  id: "cfg-summary",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.test/v1",
  apiKey: "sk-summary-local",
  apiKeyStorage: "local",
  modelName: "base-chat",
  taskModels: { summary: "summary-model" },
  aiSummaries: true,
  requestTimeoutMs: 5000,
  maxOutputTokens: 1000,
  temperature: 0.2,
  topP: 1,
  streaming: false,
  jsonMode: true,
  customHeaders: {},
  extraParams: {},
  modelProfile: { id: "p", providerId: "openai-compatible", modelName: "base-chat", supportsJsonMode: true, supportsPromptCaching: false, supportsStreaming: false, currency: "USD" },
  cacheConfig: { supportsCaching: false },
  createdAt: 0,
  updatedAt: 0,
};

const events: GameEvent[] = [{
  id: "event-death", timelineId: "w1:main", turnId: "turn-50", seq: 10, type: "CHARACTER_DIED", actorId: "player",
  targetIds: ["npc-1"], payload: { characterId: "npc-1", cause: "风暴" }, occurredAt: 100, sourceActionId: "act-1", rulesetVersion: 1, importance: "S",
}];

describe("AI 记忆摘要", () => {
  beforeEach(async () => { await resetDatabase(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("使用摘要任务模型写摘要，同时保留本地关键事实与事件引用", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ summary: "风暴中，守灯人死于风暴，港口随后封闭了北面的航道。" }) } }],
      usage: { prompt_tokens: 100, completion_tokens: 24 },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await new MemoryService().createSummary("w1", "w1:main", events, config);
    const saved = (await summariesRepository.byTimeline("w1:main"))[0];
    const requestBody = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { model: string };
    expect(result).toEqual({ ok: true, problems: [] });
    expect(requestBody.model).toBe("summary-model");
    expect(saved.content).toContain("守灯人死于风暴");
    expect(saved.keyFacts).toEqual(["CHARACTER_DIED:characterId=npc-1, cause=风暴"]);
    expect(saved.sourceEventIds).toEqual(["event-death"]);
  });
});
