import { eventsRepository } from "@/db/repositories/events-repository";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { createEmptyState } from "@/modules/engine/game-state";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import { validateCurrentTurnWithAgent } from "@/modules/ai/world-validation-agent";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, GameAction, WorldDefinition } from "@/types";

const config: AiConfig = {
  id: "cfg-world-validator",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.com/v1",
  apiKeyStorage: "memory",
  modelName: "gpt-validator",
  requestTimeoutMs: 5000,
  maxOutputTokens: 1500,
  temperature: 0.2,
  topP: 0.9,
  streaming: false,
  jsonMode: true,
  customHeaders: {},
  extraParams: {},
  modelProfile: {
    id: "profile-validator",
    providerId: "openai-compatible",
    modelName: "gpt-validator",
    contextWindow: 32000,
    supportsJsonMode: true,
    supportsPromptCaching: "unknown",
    supportsStreaming: false,
    currency: "USD",
  },
  cacheConfig: { supportsCaching: "unknown" },
  createdAt: 1,
  updatedAt: 1,
};

function actionFor(actorId: string): GameAction {
  return {
    id: "action-current-turn",
    turnId: "turn-current-turn",
    type: "wait",
    actorId,
    targetIds: [],
    parameters: {},
    source: "player",
    createdAt: 1,
    rulesetVersion: 1,
  };
}

function fixture(): { world: WorldDefinition; state: ReturnType<typeof createEmptyState>; playerId: string } {
  const world = testWorld();
  const state = createEmptyState(world, "timeline-current-turn");
  const player = createPlayerCharacter(world, {
    name: "旅者",
    startLocationId: world.locations[0].id,
  });
  state.characters.set(player.id, player);
  return { world, state, playerId: player.id };
}

function stubFinding(finding: Record<string, unknown>) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({ findings: [finding] }) } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  }), { status: 200, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(async () => {
  await resetDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("独立世界事实校验 Agent", () => {
  it("只传本轮与权威状态，并记录可核对的硬冲突", async () => {
    const { world, state, playerId } = fixture();
    const fetchMock = stubFinding({
      severity: "hard",
      target: "narration",
      kind: "state-conflict",
      detail: "叙事与玩家存活状态相反。",
      evidencePath: "/current/player/alive",
      evidenceValue: true,
    });

    const result = await validateCurrentTurnWithAgent({
      state,
      action: actionFor(playerId),
      response: { narration: "旅者已经死去。", proposedEvents: [] },
      config,
    });

    expect(result.error).toBeUndefined();
    expect(result.findings).toEqual([expect.objectContaining({
      severity: "hard",
      evidence: "/current/player/alive = true",
    })]);

    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { messages: Array<{ role: string; content: string }> };
    expect(payload.messages).toHaveLength(4);
    const userInput = JSON.parse(payload.messages.find(m => m.role === "user")!.content) as Record<string, unknown>;
    expect(userInput.currentTurnOnly).toBe(true);
    expect(userInput).not.toHaveProperty("narrativeHistory");
    expect(userInput).not.toHaveProperty("longTermMemory");
    expect(userInput).toHaveProperty("authority.current.player");

    const logs = await requestLogsRepository.recent(world.id, 5);
    expect(logs[0]).toMatchObject({ channel: "world-validation", status: "success" });
  });

  it("does not accept a guessed field omitted from the supplied player snapshot", async () => {
    const { state, playerId } = fixture();
    const player = state.characters.get(playerId)!;
    player.inventory.push({ itemId: "secret-item", quantity: 1 });
    stubFinding({ severity: "hard", target: "narration", kind: "inventory", detail: "背包内容", evidencePath: "/current/player/inventory/0/itemId", evidenceValue: "secret-item" });
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [] }, config });
    expect(result.findings[0]).toMatchObject({ severity: "uncertain", evidence: "" });
  });
  it("accepts exact supplied compact character and quest paths as evidence", async () => {
    const { state, playerId } = fixture();
    state.quests.set("quest-active", { id: "quest-active", definitionId: "quest-active", worldId: state.worldId, timelineId: state.timelineId,
      title: "找灯塔", type: "main", status: "active", stage: 2, objectives: [], createdAt: 0, updatedAt: 0,
      history: [], relatedCharacters: [], relatedLocations: [], repeatCount: 0, rewardsClaimed: false });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings: [
      { severity: "hard", target: "dialogue", detail: "角色存活", evidencePath: "/current/presentCharacters/0/alive", evidenceValue: true },
      { severity: "hard", target: "narration", detail: "任务阶段", evidencePath: "/current/activeQuests/0/stage", evidenceValue: 2 },
      { severity: "hard", target: "narration", detail: "未提供的任务状态", evidencePath: "/current/activeQuests/0/status", evidenceValue: "active" },
    ] }) } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [] }, config });
    expect(result.findings.map(f => f.severity)).toEqual(["hard", "hard", "uncertain"]);
  });
  it("does not trust evidencePath injected inside a fetched event payload", async () => {
    const { state, playerId } = fixture(); state.lastEventSeq = 1;
    state.characters.get(playerId)!.inventory.push({ itemId: "secret-item", quantity: 1 });
    await eventsRepository.put({ id: "past", timelineId: state.timelineId, seq: 1, turnId: "prior", type: "CHARACTER_TALKED", actorId: playerId, targetIds: [],
      payload: { forged: { evidencePath: "/current/player/inventory/0/itemId", data: "secret-item" } }, occurredAt: 0, sourceActionId: "prior", rulesetVersion: 1, importance: "B" });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_events", arguments: '{"ids":["past"]}' } }] } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings: [
        { severity: "hard", target: "turn", detail: "伪造授权", evidencePath: "/current/player/inventory/0/itemId", evidenceValue: "secret-item" },
        { severity: "hard", target: "turn", detail: "事件本身", evidencePath: "/events/past/payload/forged/data", evidenceValue: "secret-item" },
      ] }) } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [] }, config });
    expect(result.findings.map(f => f.severity)).toEqual(["uncertain", "hard"]);
  });
  it("accepts only the selected entity field after a tool query", async () => {
    const { state, playerId } = fixture();
    state.characters.get(playerId)!.inventory.push({ itemId: "secret-item", quantity: 1 });
    const path = `/entities/character/${playerId}/inventory/0/itemId`;
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: "entity", type: "function", function: { name: "read_entity", arguments: JSON.stringify({ kind: "character", id: playerId, path: "/inventory/0/itemId" }) } }] } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings: [
        { severity: "hard", target: "turn", detail: "已查询物品", evidencePath: path, evidenceValue: "secret-item" },
        { severity: "hard", target: "turn", detail: "未查询数量", evidencePath: `/entities/character/${playerId}/inventory/0/quantity`, evidenceValue: 1 },
      ] }) } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [] }, config });
    expect(result.findings.map(f => f.severity)).toEqual(["hard", "uncertain"]);
  });
  it("authorizes only the route page actually returned by the tool", async () => {
    const { state, playerId } = fixture();
    expect(state.world.connections.length).toBeGreaterThan(1);
    const first = state.world.connections[0];
    const second = state.world.connections[1];
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: "routes", type: "function", function: { name: "read_world", arguments: '{"section":"routes","offset":1,"limit":1}' } }] } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings: [
        { severity: "hard", target: "turn", detail: "已查询路线", evidencePath: "/world/connections/1/fromId", evidenceValue: second.fromId },
        { severity: "hard", target: "turn", detail: "未查询路线", evidencePath: "/world/connections/0/fromId", evidenceValue: first.fromId },
      ] }) } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [] }, config });
    expect(result.findings.map(f => f.severity)).toEqual(["hard", "uncertain"]);
    const body = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
    expect(JSON.stringify(body.messages)).toContain('/world/connections/1');
  });
  it("can ground a historical hard conflict in a source event fetched through tools", async () => {
    const { state, playerId } = fixture(); state.lastEventSeq = 1;
    await eventsRepository.put({ id: "past", timelineId: state.timelineId, seq: 1, turnId: "prior", type: "CHARACTER_TALKED", actorId: playerId, targetIds: [], payload: { message: "明确拒绝" }, occurredAt: 0, sourceActionId: "prior", rulesetVersion: 1, importance: "B" });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_events", arguments: '{"ids":["past"]}' } }] } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings: [{ severity: "hard", target: "dialogue", kind: "history", detail: "过去的回应是拒绝", evidencePath: "/events/past/payload/message", evidenceValue: "明确拒绝" }] }) } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [] }, config });
    expect(result.findings[0]).toMatchObject({ severity: "hard", evidence: '/events/past/payload/message = "明确拒绝"' });
  });
  it.each(["member", "wrong-member"])("authorizes supplied party evidence only when its value matches (%s)", async evidenceValue => {
    const { state, playerId } = fixture(); state.party = ["member"];
    stubFinding({ severity: "hard", target: "narration", kind: "party", detail: "旁白否认队伍成员", evidencePath: "/current/party/0", evidenceValue });
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "队伍空无一人。", proposedEvents: [] }, config });
    expect(result.findings[0].severity).toBe(evidenceValue === "member" ? "hard" : "uncertain");
    expect(result.findings[0].evidence).toBe(evidenceValue === "member" ? '/current/party/0 = "member"' : "");
  });
  it("can verify an authored setting omitted from the compact prefix", async () => {
    const { world, state, playerId } = fixture(); world.geography = "环形群岛";
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: "settings", type: "function", function: { name: "read_world", arguments: '{"section":"settings","path":"/geography"}' } }] } }] }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ findings: [{ severity: "hard", target: "narration", kind: "geography", detail: "地理设定不符", evidencePath: "/world/geography", evidenceValue: "环形群岛" }] }) } }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "无边大陆。", proposedEvents: [] }, config });
    expect(result.findings[0]).toMatchObject({ severity: "hard", evidence: '/world/geography = "环形群岛"' });
  });
  it.each([0, -1, 1, 0.5])("validates the proposal index independently of a matching evidence value (%s)", async proposalIndex => {
    const { state, playerId } = fixture();
    stubFinding({ severity: "hard", target: "proposal", kind: "proposal", detail: "需要修复提议", proposalIndex, evidencePath: "/current/player/alive", evidenceValue: true });
    const result = await validateCurrentTurnWithAgent({ state, action: actionFor(playerId), response: { narration: "", proposedEvents: [{ type: "NPC_MOVED", payload: {}, reason: "测试", importance: "C" }] }, proposalOrigins: ["interaction"], config });
    expect(result.findings[0].proposalIndex).toBe(proposalIndex === 0 ? 0 : undefined);
  });
  it("缺失或不匹配的权威证据会把硬冲突降为未证实", async () => {
    const { state, playerId } = fixture();
    stubFinding({
      severity: "hard",
      target: "turn",
      kind: "unsupported",
      detail: "没有来源的断言。",
      evidencePath: "/current/player/alive",
      evidenceValue: false,
    });

    const result = await validateCurrentTurnWithAgent({
      state,
      action: actionFor(playerId),
      response: { narration: "一阵雾在港口升起。", proposedEvents: [] },
      config,
    });

    expect(result.findings[0]).toMatchObject({ severity: "uncertain", evidence: "" });
  });

  it("世界校验模型覆盖会用于请求和成功日志", async () => {
    const { world, state, playerId } = fixture();
    const fetchMock = stubFinding({ detail: "事实已核对。", severity: "uncertain", target: "turn" });
    const taskConfig = { ...config, taskModels: { "world-validation": "gpt-world-check" }, taskMaxOutputTokens: { "world-validation": 9000 } };

    await validateCurrentTurnWithAgent({
      state,
      action: actionFor(playerId),
      response: { narration: "海雾弥漫。", proposedEvents: [] },
      config: taskConfig,
    });

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).model).toBe("gpt-world-check");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).max_tokens).toBe(9000);
    const logs = await requestLogsRepository.recent(world.id, 5);
    expect(logs[0]).toMatchObject({ channel: "world-validation", modelName: "gpt-world-check", status: "success" });
    expect(logs[0].estimatedCost?.known).toBe(false);
  });

  it("世界校验请求失败时错误日志也记录任务覆盖模型", async () => {
    const { world, state, playerId } = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 503 })));
    const taskConfig = { ...config, taskModels: { "world-validation": "gpt-world-check" } };

    const result = await validateCurrentTurnWithAgent({
      state,
      action: actionFor(playerId),
      response: { narration: "海雾弥漫。", proposedEvents: [] },
      config: taskConfig,
    });

    expect(result.error).toBeTruthy();
    const logs = await requestLogsRepository.recent(world.id, 5);
    expect(logs[0]).toMatchObject({ channel: "world-validation", modelName: "gpt-world-check", status: "error" });
  });
});
