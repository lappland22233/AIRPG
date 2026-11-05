import { afterEach, describe, expect, it, vi } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { decideNpcActions, gateNpcAgencyProposals } from "@/modules/ai/npc-agency";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, ProposedEvent, WorldDefinition } from "@/types";
import type { AiConfig } from "@/types";
import type { ValidatedProposal } from "@/modules/ai/output-validator";

async function gameState() {
  await resetDatabase();
  const world: WorldDefinition = testWorld();
  const runtime = await GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
  const state = runtime.getState();
  const player = [...state.characters.values()].find((character) => character.kind === "player")!;
  const npc = [...state.characters.values()].find((character) => character.kind === "npc")!;
  npc.locationId = player.locationId;
  return { state, player, npc };
}

const config: AiConfig = {
  id: "cfg-npc-agency",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.test/v1",
  apiKeyStorage: "memory",
  modelName: "chat-model",
  requestTimeoutMs: 5000,
  maxOutputTokens: 1000,
  temperature: 0.3,
  topP: 1,
  streaming: false,
  jsonMode: true,
  customHeaders: {},
  extraParams: {},
  modelProfile: { id: "p", providerId: "openai-compatible", modelName: "chat-model", currency: "USD", supportsJsonMode: true, supportsPromptCaching: false, supportsStreaming: false },
  cacheConfig: { supportsCaching: false },
  createdAt: 0,
  updatedAt: 0,
};

afterEach(() => { vi.unstubAllGlobals(); });

function proposal(type: string, actorId: string, payload: Record<string, unknown>): ProposedEvent {
  return { type, actorId, targetIds: [], payload, reason: "test", importance: "B" };
}

describe("NPC 自主行动权限", () => {
  it("传入亲眼目睹的玩家到来、交谈和伤害，隐藏未目睹的内容", async () => {
    const { state, player, npc } = await gameState();
    state.world.narrativeConfig.npcProactivity = 1;
    state.world.narrativeConfig.npcAgency = { enabled: true, maxNpcActorsPerTurn: 1 };
    const other = [...state.characters.values()].find(c => c.kind === "npc" && c.id !== npc.id)!;
    other.locationId = player.locationId;
    const event = (id: string, type: string, payload: Record<string, unknown>, targetIds: string[] = []): GameEvent => ({
      id, type, timelineId: state.timelineId, turnId: "turn-1", seq: 1, actorId: player.id, targetIds, payload,
      occurredAt: state.worldTime, sourceActionId: "act", rulesetVersion: state.rulesetVersion, importance: "C",
    });
    const events = [
      event("arrive", "PLAYER_MOVED", { fromLocationId: "secret-origin", toLocationId: npc.locationId, travelMinutes: 9 }),
      event("talk", "CHARACTER_TALKED", { characterId: other.id, topic: "天气", message: "要下雨了。" }, [other.id]),
      event("damage", "DAMAGE_APPLIED", { targetId: other.id, amount: 1, damageType: "hit" }, [other.id]),
      event("private", "PLAYER_INTENT_DECLARED", { intent: "我有秘密计划" }),
    ];
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ narration: "", proposedEvents: [] }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await decideNpcActions({ state, config, turnId: "turn-1", events });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const context = JSON.parse(body.messages.find((m: { role: string }) => m.role === "user").content);
    expect(context.playerActionEvents.map((e: GameEvent) => e.id)).toEqual(["arrive", "talk", "damage"]);
    expect(context.playerActionEvents[0].payload).toEqual({ toLocationId: npc.locationId });
    expect(JSON.stringify(context)).not.toContain("secret-origin");
    expect(JSON.stringify(context)).not.toContain("我有秘密计划");
  });
  it("解析 narration 为空但包含合法事件的自主行动响应", async () => {
    const { state, npc } = await gameState();
    state.world.narrativeConfig.npcProactivity = 1;
    state.world.narrativeConfig.npcAgency = { enabled: true, maxNpcActorsPerTurn: 1 };
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        narration: "",
        proposedEvents: [{
          type: "CHARACTER_TALKED",
          actorId: npc.id,
          targetIds: [],
          payload: { characterId: npc.id, topic: "海况", message: "今晚风浪转大。" },
          reason: "NPC 自主提醒",
          importance: 0.2,
        }],
      }) } }],
      usage: { prompt_tokens: 10, completion_tokens: 8 },
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await decideNpcActions({ state, config: { ...config, taskMaxOutputTokens: { npcAgency: 7000 } }, turnId: "turn-1" as never, events: [] });

    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).max_tokens).toBe(7000);
    expect(result?.proposedEvents.map((event) => event.type)).toEqual(["CHARACTER_TALKED"]);
  });

  it("C10：非预算错误（HTTP 401）降级为跳过该 NPC，不整轮失败", async () => {
    const { state } = await gameState();
    state.world.narrativeConfig.npcProactivity = 1;
    state.world.narrativeConfig.npcAgency = { enabled: true, maxNpcActorsPerTurn: 2 };
    // 所有请求返回 401：非可重试、非 agent_budget、非 aborted → 修复前会 throw 整轮失败。
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: "invalid key" } }), { status: 401, headers: { "Content-Type": "application/json" } })));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await decideNpcActions({ state, config, turnId: "turn-1" as never, events: [] });
    // 降级：返回空提议而非抛错，并记录 warning（不整轮失败）。
    expect(result).not.toBeNull();
    expect(result!.proposedEvents).toEqual([]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("保留通用校验器标为 allowed=false 的合法 confirm 提议", async () => {
    const { state, npc } = await gameState();
    const event = proposal("QUEST_COMPLETED", npc.id, { questId: "q-main" });
    const result = gateNpcAgencyProposals({
      response: { narration: "", proposedEvents: [] },
      proposedEvents: [],
      decisions: [{ event, index: 0, decision: { tier: "confirm", allowed: false, reason: "需要玩家确认" } }],
      rejected: [{ event, index: 0, reason: "需要玩家确认" }],
    }, state);

    expect(result.proposedEvents).toEqual([]);
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0].decision.tier).toBe("confirm");
    expect(result.decisions[0].decision.allowed).toBe(false);
    expect(result.rejected).toEqual([]);
  });

  it("只自动结算附近存活 NPC 的低影响行为，重要变化转待确认，危险或越权行为拒绝", async () => {
    const { state, player, npc } = await gameState();
    const events = [
      proposal("CHARACTER_TALKED", npc.id, { characterId: npc.id, topic: "天气", message: "海风转冷" }),
      proposal("QUEST_COMPLETED", npc.id, { questId: "q-main" }),
      proposal("DAMAGE_APPLIED", npc.id, { targetId: player.id, amount: 2 }),
      proposal("CHARACTER_TALKED", player.id, { characterId: npc.id, topic: "天气", message: "玩家假扮 NPC" }),
    ];
    const validated: ValidatedProposal = {
      response: { narration: "", proposedEvents: [], },
      proposedEvents: [events[0]],
      decisions: events.map((event, index) => ({
        event,
        index,
        decision: { tier: "conditional", allowed: true, reason: "原始规则允许" },
      })),
      rejected: [],
    };

    const result = gateNpcAgencyProposals(validated, state, 3);
    expect(result.proposedEvents.map((event) => event.type)).toEqual(["CHARACTER_TALKED"]);
    expect(result.decisions.filter((item) => item.decision.tier === "confirm").map((item) => item.event.type)).toEqual(["QUEST_COMPLETED"]);
    expect(result.decisions.some((item) => item.event.type === "DAMAGE_APPLIED")).toBe(false);
    expect(result.rejected).toHaveLength(2);
  });

  it("限制单回合数量，并剔除不在玩家地点的 NPC", async () => {
    const { state, npc } = await gameState();
    const anotherNpc = [...state.characters.values()].find((character) => character.kind === "npc" && character.id !== npc.id)!;
    anotherNpc.locationId = "far-away";
    const events = [
      proposal("CHARACTER_TALKED", npc.id, { characterId: npc.id }),
      proposal("CHARACTER_TALKED", anotherNpc.id, { characterId: anotherNpc.id }),
      proposal("NPC_MOVED", npc.id, { characterId: npc.id, fromLocationId: npc.locationId, toLocationId: npc.locationId }),
      proposal("CHARACTER_TALKED", npc.id, { characterId: npc.id }),
    ];
    const validated: ValidatedProposal = {
      response: { narration: "", proposedEvents: [] },
      proposedEvents: [],
      decisions: events.map((event, index) => ({ event, index, decision: { tier: "auto", allowed: true, reason: "ok" } })),
      rejected: [],
    };

    const result = gateNpcAgencyProposals(validated, state, 2);
    expect(result.proposedEvents).toHaveLength(2);
    expect(result.rejected.map((item) => item.reason)).toEqual([
      "自主行动只能由当前地点存活的 NPC 发起",
      "超过本回合 NPC 自主行动上限",
    ]);
  });
});
