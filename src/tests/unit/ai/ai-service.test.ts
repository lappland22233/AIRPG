import { stubAgentStory } from "@/tests/helpers/agent-test-utils";
import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { aiService } from "@/modules/ai/ai-service";
import { buildPrompt, PROMPT_VERSION } from "@/modules/ai/prompt-builder";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { loadUsageReport } from "@/modules/ai/usage-service";
import { validateCurrentTurnWithAgent } from "@/modules/ai/world-validation-agent";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import type { AiConfig, WorldDefinition } from "@/types";
import type { GameRuntime as Runtime } from "@/modules/engine/turn-pipeline";

// These tests target the generation channels and request accounting directly;
// current-turn validation has its own focused tests.
vi.mock("@/modules/ai/world-validation-agent", () => ({
  validateCurrentTurnWithAgent: vi.fn(async () => ({ findings: [] })),
}));

let world: WorldDefinition;
let runtime: Runtime;
let playerId: string;
let config: AiConfig;

const baseConfig = (): AiConfig => ({
  id: "cfg-test",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.com/v1",
  apiKeyStorage: "memory",
  modelName: "gpt-test",
  requestTimeoutMs: 5000,
  maxOutputTokens: 2000,
  temperature: 0.8,
  topP: 0.95,
  streaming: false,
  jsonMode: true,
  customHeaders: {},
  extraParams: {},
  modelProfile: {
    id: "p1", providerId: "openai-compatible", modelName: "gpt-test",
    supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD",
  },
  cacheConfig: { supportsCaching: "unknown" },
  // 这些用例覆盖的是单次模式（密钥/用量/流式）；双通道另有 split-generation.test.ts
  narrativeMode: "combined",
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

function stubStory(story: Record<string, unknown>, usage?: unknown): void {
  vi.stubGlobal("fetch", stubAgentStory(story, usage ?? { prompt_tokens: 500, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 400 } }));
}

beforeEach(async () => {
  await resetDatabase();
  vi.mocked(validateCurrentTurnWithAgent).mockReset().mockResolvedValue({ findings: [] });
  world = testWorld();
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, { name: "测试者", startLocationId: world.locations[0].id, startingGold: 100 });
  playerId = runtime.getPlayer()!.id;
  config = baseConfig();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("密钥转发（真实故障回归）", () => {
  it("「仅会话内存」策略下请求头也带 Authorization（修前适配器只读配置记录里的 apiKey → 静默 401）", async () => {
    const { setMemoryKey } = await import("@/modules/ai/secure-config");
    // 模拟设置页保存：记录里没有 apiKey（内存策略），密钥只存在会话内存
    const memoryConfig = { ...config, apiKey: undefined, apiKeyStorage: "memory" as const };
    setMemoryKey(memoryConfig.id, "sk-memory-1234567890");

    stubStory({ narration: "雾散了一些。", proposedEvents: [] });
    await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-key", turnId: "t-key", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config: memoryConfig,
    });

    const fetchMock = globalThis.fetch as unknown as { mock: { calls: Array<[string, { headers: Record<string, string> }]> } };
    const headers = fetchMock.mock.calls[0][1].headers;
    expect(headers.Authorization).toBe("Bearer sk-memory-1234567890");
  });

  it("记录内密钥（local 策略）优先于请求级空值", async () => {
    const localConfig = { ...config, apiKey: "sk-local-1234567890", apiKeyStorage: "local" as const };
    stubStory({ narration: "雾散了一些。", proposedEvents: [] });
    await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-key2", turnId: "t-key2", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config: localConfig,
    });
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: Array<[string, { headers: Record<string, string> }]> } };
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer sk-local-1234567890");
  });
});

describe("任务模型路由", () => {
  it("叙事调用和请求日志使用任务覆盖模型；未配置该模型价格时不冒报费用", async () => {
    const routed = {
      ...config,
      taskModels: { narration: "fast-narrator" },
      modelProfile: { ...config.modelProfile, inputPrice: 1, outputPrice: 2 },
    };
    stubStory({ narration: "雾散了一些。", proposedEvents: [] });
    await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-route", turnId: "turn-route", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config: routed,
    });
    const fetchMock = globalThis.fetch as unknown as { mock: { calls: Array<[string, { body: string }]> } };
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("fast-narrator");
    const logs = await requestLogsRepository.recent(world.id, 10);
    expect(logs[0].modelName).toBe("fast-narrator");
    expect(logs[0].estimatedCost?.known).toBe(false);
  });
});

describe("AI 用量记账（失败调用与汇总）", () => {
  it("失败调用也写请求日志：分类 + 脱敏摘要，不回显供应商原文", async () => {
    const secretBody = "invalid key sk-leak1234567890: upstream said no";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(secretBody, { status: 401, headers: { "Content-Type": "text/plain" } })),
    );

    await expect(
      aiService.generate({
        state: runtime.getState(),
        action: { id: "act-ai-fail", turnId: "t-fail", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
        config,
      }),
    ).rejects.toThrow();

    const logs = await requestLogsRepository.recent(world.id, 10);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("error");
    expect(logs[0].errorType).toBe("http_401");
    expect(logs[0].retryCount).toBe(0);
    expect(logs[0].durationMs).toBeGreaterThanOrEqual(0);
    // 脱敏：日志里不得出现供应商原文或其中的密钥片段
    expect(logs[0].errorMessageSanitized ?? "").not.toContain("sk-leak1234567890");
    expect(logs[0].errorMessageSanitized ?? "").not.toContain("upstream said no");
  });

  it("成功与失败混排时的用量汇总：按时间线过滤 + token 合计 + 状态分桶", async () => {
    stubStory({ narration: "雾散了一些。", proposedEvents: [] });
    await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-ok", turnId: "t-ok", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config,
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("boom", { status: 500 })));
    await expect(
      aiService.generate({
        state: runtime.getState(),
        action: { id: "act-ai-err", turnId: "t-err", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
        config,
      }),
    ).rejects.toThrow();

    const report = await loadUsageReport(world.id, runtime.timelineId);
    expect(report.requests).toBe(4);
    expect(report.success).toBe(1);
    expect(report.failed).toBe(3);
    // 成功那次带用量（prompt 500 / completion 120 / 缓存读取 400），失败那次无用量
    expect(report.promptTokens).toBe(1000);
    expect(report.completionTokens).toBe(240);
    expect(report.cachedReadTokens).toBe(800);
    expect(report.cacheHitRate).toBeCloseTo(0.8, 5);
    expect(report.last?.status).toBe("error");
    const failedCall = report.recent.find((row) => row.status === "error");
    expect(failedCall?.errorType).toBe("http_5xx");
    expect(failedCall?.errorMessageSanitized).toBeTruthy();
    expect(report.byModel).toEqual([
      { modelName: "gpt-test", requests: 4, promptTokens: 1000, completionTokens: 240, cachedReadTokens: 800 },
    ]);
    // 其它时间线不计入
    const other = await loadUsageReport(world.id, "main-other");
    expect(other.requests).toBe(0);

    await requestLogsRepository.put({
      id: "worldgen-log", requestId: "worldgen-log", worldId: world.id, timelineId: "world-gen",
      providerId: "openai-compatible", modelName: "gpt-test", promptVersion: "world-gen-v2",
      channel: "world-gen", usage: { promptTokens: 20, completionTokens: 5 }, durationMs: 100,
      status: "success", retryCount: 0, createdAt: Date.now(),
      diagnostics: { prompt: [{ role: "user", content: "测试设定" }], responseText: "{}", localParse: "解析通过" },
    });
    const worldReport = await loadUsageReport(world.id, runtime.timelineId, { scope: "world" });
    expect(worldReport.requests).toBe(5);
    expect(worldReport.scope).toBe("world");
    expect(worldReport.recent.find((row) => row.id === "worldgen-log")?.diagnostics?.localParse).toBe("解析通过");
  });

  it("供应商未返回缓存字段时命中率显示为未知（不冒充 0）", async () => {
    stubStory({ narration: "雾散了一些。", proposedEvents: [] }, { prompt_tokens: 300, completion_tokens: 80 });
    await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-nocache", turnId: "t-nocache", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config,
    });
    const report = await loadUsageReport(world.id, runtime.timelineId);
    expect(report.providerReportsCache).toBe(false);
    expect(report.cacheHitRate).toBeNull();
    expect(report.promptTokens).toBe(600);
  });
});

describe("prompt-builder 分层上下文", () => {
  it("稳定前缀不含时间戳/随机 ID；动态上下文包含真实状态", () => {
    const createdAt = Date.now();
    const prompt = buildPrompt(runtime.getState(), {
      id: "act-1", turnId: "turn-1", type: "move", actorId: playerId, targetIds: [],
      parameters: { toLocationId: world.locations[1].id }, source: "player", createdAt, rulesetVersion: 1,
    }, config);
    expect(prompt.promptVersion).toBe(PROMPT_VERSION);
    const [system, constraint, dynamic, actionMessage] = prompt.messages;
    // 稳定前缀：世界规则与输出 Schema，无易变数据
    expect(system.content).toContain(world.name);
    expect(system.content).toContain("生命上限");
    expect(system.content).not.toContain("act-1");
    expect(system.content).not.toContain(String(createdAt)); // 无本次行动的毫秒时间戳
    expect(constraint.role).toBe("system");
    expect(constraint.content).toContain("只输出 JSON");
    // 动态上下文：当前状态
    expect(dynamic.content).toContain("测试者");
    expect(dynamic.content).toContain("灰鸦港");
    expect(actionMessage.content).toContain('"type":"move"');
    expect(actionMessage.role).toBe("user");
    expect(prompt.stablePrefixHash).toMatch(/^[0-9a-f]+$/);
  });

  it("相同世界状态产生相同稳定前缀哈希（缓存友好）", () => {
    const action = { id: "a", turnId: "t", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player" as const, createdAt: 1, rulesetVersion: 1 };
    const h1 = buildPrompt(runtime.getState(), action, config).stablePrefixHash;
    const h2 = buildPrompt(runtime.getState(), action, config).stablePrefixHash;
    expect(h1).toBe(h2);
  });
});

describe("AiService 端到端（Mock API）", () => {
  it("硬冲突会触发一次带证据的定向重写", async () => {
    vi.mocked(validateCurrentTurnWithAgent)
      .mockResolvedValueOnce({ findings: [{
        severity: "hard",
        target: "narration",
        kind: "state-conflict",
        detail: "旁白称玩家已死亡，但玩家仍存活。",
        evidence: "/current/player/alive = true",
        correction: "保留玩家存活状态。",
      }] })
      .mockResolvedValueOnce({ findings: [] });
    stubStory({ narration: "雾散了一些。", proposedEvents: [], continuityNotes: [{ subjectIds: [playerId], claim: "此前仍存活" }] });

    const result = await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-validation-retry", turnId: "t-validation-retry", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config,
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    const fetchMock = globalThis.fetch as unknown as { mock: { calls: Array<[string, { body: string }]> } };
    expect(fetchMock.mock.calls).toHaveLength(2);
    expect(JSON.stringify(JSON.parse(fetchMock.mock.calls[1][1].body))).toContain("独立世界事实校验发现硬冲突");
    expect(result.unresolvedWorldConflict).toBe(false);
    expect(result.worldValidationFindings).toHaveLength(1);
  });

  it("基于真实状态生成叙事并提出合法事件；合法事件经管道提交改变状态", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "码头商人", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    stubStory({
      narration: "码头商人递来一枚铜护符，海雾在他的斗篷上凝结成水珠。",
      dialogue: [{ characterId: npc.id, text: "拿好它，雾里用得着。", emotion: "温和" }],
      proposedEvents: [
        { type: "ITEM_ACQUIRED", actorId: playerId, payload: { itemId: world.items[4].id, quantity: 1, instanceId: "inst-mock-1", source: "码头商人赠予" }, reason: "商人赠予护符", importance: 0.7 },
      ],
      suggestedChoices: [{ id: "c1", text: "道谢并询问雾的事情", action: { type: "talk", actorId: playerId, targetIds: [npc.id], parameters: { topic: "海雾" } } }],
    });

    const result = await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-1", turnId: "turn-ai-1", type: "talk", actorId: playerId, targetIds: [npc.id], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config,
    });

    expect(result.response.narration).toContain("码头商人");
    expect(result.validated.proposedEvents).toHaveLength(1);
    expect(result.validated.rejected).toHaveLength(0);
    expect(result.log.usage.promptTokens).toBe(500);
    expect(result.log.usage.cachedReadTokens).toBe(400);

    // 提议经回合管道提交后才生效
    const before = runtime.getPlayer()!.inventory.length;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: world.items[4].id, quantity: 1 } });
    expect(runtime.getPlayer()!.inventory.length).toBe(before + 1);

    // 请求日志已持久化
    const logs = await requestLogsRepository.recent(world.id);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs[0].modelName).toBe("gpt-test");
  });

  it("非法事件提议被拒绝且不改变状态", async () => {
    stubStory({
      narration: "你突然获得了一百万金币。",
      proposedEvents: [
        { type: "GOLD_CHANGED", actorId: playerId, payload: { currencyId: world.currencies[0].id, delta: 1000000, reason: "叙事强行给予" }, reason: "不劳而获", importance: 0.9 },
        { type: "CHARACTER_DIED", actorId: playerId, payload: { characterId: playerId, cause: "剧情杀" }, reason: "戏剧性", importance: 0.99 },
      ],
    });
    const result = await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-2", turnId: "t", type: "inspect", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config,
    });
    // 金币事件权限层通过（conditional）但必须经规则引擎复核——引擎无从得知这笔钱的来源，
    // 因此测试聚焦：不可逆事件被权限层直接拒绝
    const diedRejected = result.validated.rejected.find((r) => r.event.type === "CHARACTER_DIED");
    expect(diedRejected).toBeDefined();
    expect(diedRejected!.reason).toContain("不可逆");
    // 状态未被叙事改变
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id] ?? 0).toBe(100);
    expect(runtime.getPlayer()!.alive).toBe(true);
  });

  it("流式模式：onDelta 逐段回调并完成结构化解析", async () => {
    // 用具体动作的叙述（避免被空转守卫判为硬问题而触发质量重试）
    const story = { narration: "码头商人把铜护符推过柜台，指节在木面上磕出一声闷响。", proposedEvents: [] };
    const chunks = [
      `data: {"choices":[{"delta":{"content":"${JSON.stringify(story).slice(0, 10).replace(/"/g, '\\"')}"}}]}\n\n`,
      `data: {"choices":[{"delta":{"content":"${JSON.stringify(story).slice(10).replace(/"/g, '\\"')}"},"finish_reason":"stop"}],"usage":{"prompt_tokens":120,"completion_tokens":24}}\n\n`,
      "data: [DONE]\n\n",
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(stream, { status: 200 })));
    const deltas: string[] = [];
    const result = await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-3", turnId: "t", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config: { ...config, streaming: true },
      onDelta: (d) => deltas.push(d),
    });
    // 流式增量是「纯旁白文本」（从 JSON 的 narration 字段增量解码），不是原始 JSON
    expect(deltas.join("")).toBe(story.narration);
    expect(result.response.narration).toBe(story.narration);
    expect(result.log.timeToFirstTokenMs).toBeDefined();
    expect(result.log.generationDurationMs).toBeDefined();
    expect(result.log.diagnostics?.prompt.length).toBeGreaterThan(0);
    expect(result.log.diagnostics?.responseText).toContain(story.narration);
    expect(result.log.diagnostics?.localParse).toContain("Schema 通过");
    const report = await loadUsageReport(world.id, runtime.timelineId);
    expect(report.averageTokensPerSecond).toBeGreaterThan(0);
  });

  it("P2-10 流式只跑首次尝试：质量重试不再回吐拼接文本，且日志记录 retryCount", async () => {
    // 叙事固定且很短（触发质量重试），流式分支只应执行一次
    const story = { narration: "短。", proposedEvents: [] };
    let streamCalls = 0;
    const stream = () => {
      streamCalls += 1;
      return new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          const payload = JSON.stringify(story);
          controller.enqueue(encoder.encode(`data: {"choices":[{"delta":{"content":${JSON.stringify(payload)}}}]}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
    };
    // 第一次（流式）返回 SSE；质量重试走非流式，返回普通 Chat Completions JSON
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        if (call === 1) return new Response(stream(), { status: 200 });
        return new Response(
          JSON.stringify({ choices: [{ message: { content: JSON.stringify(story) } }] }),
          { status: 200 },
        );
      }),
    );

    const deltas: string[] = [];
    const result = await aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-stream-retry", turnId: "t", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config: { ...config, streaming: true },
      onDelta: (d) => deltas.push(d),
      retryPolicy: { maxRetries: 2, acceptThreshold: 0.99 },
    });

    // 流式仅一次；重试走非流式（网络请求会再发，但不会再次触发 onDelta）
    expect(streamCalls).toBe(1);
    expect(deltas.join("")).toBe("短。");
    expect(result.qualityRetries).toBeGreaterThan(0);
    expect(result.log.retryCount).toBe(0);
  });

  it("API 错误分类传递（401）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "bad key" }), { status: 401 })));
    await expect(aiService.generate({
      state: runtime.getState(),
      action: { id: "act-ai-4", turnId: "t", type: "wait", actorId: playerId, targetIds: [], parameters: {}, source: "player", createdAt: Date.now(), rulesetVersion: 1 },
      config,
    })).rejects.toThrow(/401|密钥/);
  });
});

describe("NPC 对白知识隔离", () => {
  it("每个角色拥有独立上下文，并优先响应排在第五位的目标", async () => {
    const state = runtime.getState();
    for (const [id, c] of state.characters) if (c.kind === "npc") state.characters.delete(id);
    const locationId = state.characters.get(playerId)!.locationId;
    const npcs = Array.from({ length: 5 }, (_, i) => createNpcCharacter(world, "main", { id: `private-npc-${i}`, name: `角色${i}`, locationId }));
    for (const [i, npc] of npcs.entries()) {
      npc.knowledge.push({ factId: `private-fact-${i}`, sourceEventId: `source-${i}`, knowledgeKind: "certain", learnedAt: 1 });
      state.characters.set(npc.id, npc);
    }
    state.world.narrativeConfig.dialogueRatio = 1;
    const { channelOf, response } = await import("@/tests/helpers/agent-test-utils");
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)).messages;
      const channel = channelOf(messages);
      if (channel === "dialogue") {
        const data = JSON.parse(messages.find((m: { role: string }) => m.role === "user").content).data;
        const npc = data.voices[0];
        return response({ lines: [{ characterId: npc.id, text: "你好，我听着呢。" }] });
      }
      return response(channel === "interaction" ? { proposedEvents: [] } : { narration: "雾慢慢散开，街上重新热闹起来。", proposedEvents: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const action = { id: "isolation", turnId: "isolation", type: "wait", actorId: playerId, targetIds: [] as string[], parameters: {}, source: "player" as const, createdAt: 1, rulesetVersion: 1 };
    const first = await aiService.generate({ state, action, config, allowProposals: false, retryPolicy: { maxRetries: 0, acceptThreshold: 0 } });
    expect(first.response.dialogue).toHaveLength(3);
    const dialogueCalls = fetchMock.mock.calls.filter(([, init]) => channelOf(JSON.parse(String(init?.body)).messages) === "dialogue");
    expect(dialogueCalls).toHaveLength(3);
    for (const [i, [, init]] of dialogueCalls.entries()) {
      const body = String(init?.body);
      expect(body).toContain(`private-fact-${i}`);
      for (const [j] of npcs.entries()) if (i !== j) expect(body).not.toContain(`private-fact-${j}`);
    }
    fetchMock.mockClear();
    const targeted = await aiService.generate({ state, action: { ...action, targetIds: [npcs[4].id] }, config, allowProposals: false, retryPolicy: { maxRetries: 0, acceptThreshold: 0 } });
    expect(targeted.response.dialogue?.map(line => line.characterId)).toEqual([npcs[4].id]);
    const targetedCall = fetchMock.mock.calls.find(([, init]) => channelOf(JSON.parse(String(init?.body)).messages) === "dialogue")!;
    expect(String(targetedCall[1]?.body)).toContain("private-fact-4");
    expect(String(targetedCall[1]?.body)).not.toContain("private-fact-0");
  });
  it("按配置保留长台词，并在请求额度不足时为旁白预留预算", async () => {
    const state = runtime.getState();
    for (const [id, c] of state.characters) if (c.kind === "npc") state.characters.delete(id);
    const locationId = state.characters.get(playerId)!.locationId;
    for (let i = 0; i < 10; i++) {
      const npc = createNpcCharacter(world, "main", { id: `budget-npc-${i}`, name: `角色${i}`, locationId });
      state.characters.set(npc.id, npc);
    }
    state.world.narrativeConfig.dialogueRatio = 1;
    const { channelOf, response } = await import("@/tests/helpers/agent-test-utils");
    const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)).messages;
      const channel = channelOf(messages);
      if (channel === "dialogue") {
        const data = JSON.parse(messages.find((m: { role: string }) => m.role === "user").content).data;
        expect(data.dialogueLimits.maxCharacters).toBe(600);
        return response({ lines: [{ characterId: data.voices[0].id, text: "话".repeat(450) }] });
      }
      return response({ narration: "雾慢慢散开，街上重新热闹起来。", proposedEvents: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    const action = { id: "budget-dialogue", turnId: "budget-dialogue", type: "wait", actorId: playerId, targetIds: [] as string[], parameters: {}, source: "player" as const, createdAt: 1, rulesetVersion: 1 };
    const result = await aiService.generate({ state, action, config: { ...config, dialogueMaxSpeakers: 20, dialogueMaxCharacters: 600, agentConfig: { maxRequests: 8 } }, allowProposals: false, retryPolicy: { maxRetries: 0, acceptThreshold: 0 } });
    expect(result.response.dialogue).toHaveLength(6);
    expect(result.response.dialogue?.every(line => line.text.length === 450)).toBe(true);
    expect(fetchMock.mock.calls.map(([, init]) => channelOf(JSON.parse(String(init?.body)).messages))).toEqual(["dialogue", "dialogue", "dialogue", "dialogue", "dialogue", "dialogue", "narration"]);
  });

});
