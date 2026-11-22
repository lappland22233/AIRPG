import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryService } from "@/modules/memory/memory-service";
import { eventsRepository } from "@/db/repositories/events-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { generateAiEventSummary } from "@/modules/ai/summary-service";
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

  it("收到用量后解析失败仍记录供应商已报告的 token", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "invalid" } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }), { status: 200 })));
    await expect(generateAiEventSummary({ config, worldId: "w1", timelineId: "w1:main", events })).rejects.toThrow();
    const logs = await requestLogsRepository.recent("w1", 10);
    expect(logs[0].usage).toMatchObject({ promptTokens: 100, completionTokens: 20 });
  });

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

  it("超过180条时逐批摘要，每个已保存范围均与模型实际输入一致", async () => {
    const history = Array.from({ length: 200 }, (_, i): GameEvent => ({
      ...events[0], id: `event-${i + 1}`, seq: i + 1, importance: i === 0 ? "S" : "C", payload: { marker: `event-${i + 1}` },
    }));
    const requests: Array<Array<{ id: string; seq: number }>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const batch = JSON.parse(body.messages[1].content) as Array<{ id: string; seq: number }>;
      requests.push(batch);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: `事件 ${batch[0].seq} 到 ${batch.at(-1)!.seq}。` }) } }] }), { status: 200 });
    }));
    expect(await new MemoryService().createSummary("w1", "w1:main", history, config)).toEqual({ ok: true, problems: [] });
    const saved = (await summariesRepository.byTimeline("w1:main")).sort((a, b) => a.fromSeq - b.fromSeq);
    expect(requests.map(batch => [batch[0].seq, batch.at(-1)!.seq, batch.length])).toEqual([[1, 180, 180], [181, 200, 20]]);
    expect(saved.map(summary => [summary.fromSeq, summary.toSeq, summary.content])).toEqual([[1, 180, "事件 1 到 180。"], [181, 200, "事件 181 到 200。"]]);
    expect(saved[0].sourceEventIds).toContain("event-1");
    await expect(generateAiEventSummary({ config, worldId: "w1", timelineId: "w1:main", events: history })).rejects.toThrow(/分批处理/);
  });

  it("后续批次生成失败时仅该批回退本地摘要且保留正确范围", async () => {
    const history = Array.from({ length: 181 }, (_, i): GameEvent => ({ ...events[0], id: `event-${i}`, seq: i + 1, importance: "C" }));
    let count = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      count++;
      return new Response(JSON.stringify({ choices: [{ message: { content: count === 1 ? JSON.stringify({ summary: "前一批已整理。" }) : "invalid" } }] }), { status: 200 });
    }));
    const result = await new MemoryService().createSummary("w1", "w1:main", history, config);
    const saved = (await summariesRepository.byTimeline("w1:main")).sort((a, b) => a.fromSeq - b.fromSeq);
    expect(result.ok).toBe(true);
    expect(result.problems.join(" ")).toContain("本地抽取式摘要");
    expect(saved.map(summary => [summary.fromSeq, summary.toSeq])).toEqual([[1, 180], [181, 181]]);
    expect(saved[1].content).toContain("181-181");
  });

  it("多批摘要写入失败不会留下部分范围，可重试整个回合", async () => {
    const history = Array.from({ length: 181 }, (_, i): GameEvent => ({ ...events[0], id: `event-${i}`, seq: i + 1, importance: "C" }));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "事件已整理。" }) } }] }), { status: 200 })));
    const putMany = vi.spyOn(summariesRepository, "putMany").mockRejectedValueOnce(new Error("存储失败"));
    const service = new MemoryService();
    await expect(service.createSummary("w1", "w1:main", history, config)).rejects.toThrow("存储失败");
    expect(await summariesRepository.byTimeline("w1:main")).toHaveLength(0);
    putMany.mockRestore();
    expect((await service.createSummary("w1", "w1:main", history, config)).ok).toBe(true);
    expect(await summariesRepository.byTimeline("w1:main")).toHaveLength(2);
  });

  it("拒绝保存回档后迟到的摘要，即便删掉的普通事件没有被列入关键事实引用", async () => {
    const ordinary = { ...events[0], id: "ordinary", seq: 11, importance: "C" as const };
    await eventsRepository.putMany([...events, ordinary]);
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const pending = new MemoryService().createSummary("w1", "w1:main", [...events, ordinary], config, true);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await eventsRepository.delete(ordinary.id);
    await eventsRepository.put({ ...ordinary, id: "replacement-at-same-seq" });
    finish(new Response(JSON.stringify({ choices: [{ message: { content: '{"summary":"旧时间线"}' } }] })));

    await expect(pending).resolves.toMatchObject({ ok: false });
    expect(await summariesRepository.byTimeline("w1:main")).toEqual([]);
  });

  it("相同事件范围的不同时间线各自保存，重试兼容旧摘要 ID", async () => {
    const service = new MemoryService();
    const legacy = {
      id: "sum_w1_1_1", worldId: "w1", timelineId: "w1:main", fromSeq: 1, toSeq: 1,
      turnRange: ["old", "old"] as [string, string], content: "旧摘要", keyFacts: [], createdAt: 1, sourceEventIds: [],
    };
    await summariesRepository.put(legacy);
    const first = [{ ...events[0], id: "main-event", seq: 1, timelineId: "w1:main" }];
    const branch = [{ ...events[0], id: "branch-event", seq: 1, timelineId: "w1:branch" }];
    expect((await service.createSummary("w1", "w1:main", first)).ok).toBe(true);
    expect((await service.createSummary("w1", "w1:branch", branch)).ok).toBe(true);
    const main = await summariesRepository.byTimeline("w1:main");
    const other = await summariesRepository.byTimeline("w1:branch");
    expect(main).toHaveLength(1);
    expect(main[0].id).toBe(legacy.id);
    expect(main[0].sourceEventIds).toContain("main-event");
    expect(other).toHaveLength(1);
    expect(other[0].id).not.toBe(legacy.id);
    expect(other[0].sourceEventIds).toContain("branch-event");
    expect((await service.createSummary("w1", "w1:branch", branch)).ok).toBe(true);
    expect(await summariesRepository.byTimeline("w1:branch")).toHaveLength(1);
  });
});
