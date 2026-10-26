import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { aiService, resetAiSessionStateForTests } from "@/modules/ai/ai-service";
import { createEmptyState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { agentConfig, channelOf, response } from "@/tests/helpers/agent-test-utils";
import { validateCurrentTurnWithAgent } from "@/modules/ai/world-validation-agent";
import type { GameAction } from "@/types";
vi.mock("@/modules/ai/world-validation-agent", () => ({ validateCurrentTurnWithAgent: vi.fn(async () => ({ findings: [] })) }));
const NARRATION = "老盐把腌好的鱼搬上码头，木箱在水汽里发黑。他踢开挡路的缆绳，把秤砣挂回钩上。铁链拖过石板，雾里的灯闪了一下。";
function fixture(withNpc = true) {
  const world = testWorld(); const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "旅者", startLocationId: world.locations[0].id });
  state.characters.set(player.id, player);
  const npc = createNpcCharacter(world, "main", { id: "salt", name: "老盐", locationId: player.locationId });
  if (withNpc) state.characters.set(npc.id, npc);
  const action: GameAction = { id: "act", turnId: "turn", type: withNpc ? "talk" : "wait", actorId: player.id, targetIds: withNpc ? [npc.id] : [], parameters: { message: withNpc ? "你愿意同行吗？" : undefined }, source: "player", createdAt: 1, rulesetVersion: 1 };
  return { state, world, player, npc, action, config: agentConfig(), retryPolicy: { maxRetries: 0, acceptThreshold: 0 } };
}
function mockChannels(payloads: Record<string, unknown[]>) {
  const indexes: Record<string, number> = {};
  const fn = vi.fn(async (_url: string, init?: RequestInit) => {
    const channel = channelOf(JSON.parse(String(init?.body)).messages);
    const values = payloads[channel] ?? [{ proposedEvents: [] }];
    const index = indexes[channel] ?? 0; indexes[channel] = index + 1;
    return response(values[Math.min(index, values.length - 1)]);
  });
  vi.stubGlobal("fetch", fn); return fn;
}
beforeEach(async () => { await resetDatabase(); resetAiSessionStateForTests(); vi.mocked(validateCurrentTurnWithAgent).mockReset().mockResolvedValue({ findings: [] }); });
afterEach(() => vi.unstubAllGlobals());
describe("runtime role orchestration", () => {
  it("plans world consequences after this turn's actual dialogue, then narrates", async () => {
    const input = fixture();
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "先付报酬，我才同行。" }] }], interaction: [{ proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
    expect(bodies.map(b => channelOf(b.messages))).toEqual(["dialogue", "interaction", "narration"]);
    expect(bodies[1].messages.find((m: { role: string }) => m.role === "user").content).toContain("先付报酬，我才同行。");
    expect(result.narrativeMode).toBe("agent");
    expect(result.logs.map(l => l.channel)).toEqual(["dialogue", "interaction", "narration"]);
    expect(result.response.narration).toBe(NARRATION);
  });
  it("includes matching NPC conversation history and publishes provisional dialogue", async () => {
    const input = fixture(); const onDialogueReady = vi.fn();
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "退潮再去。" }] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    await aiService.generate({ ...input, onDialogueReady, narrativeHistory: [{ turnId: "old", narration: "", eventTypes: [], targetCharacterIds: [input.npc.id], playerMessage: "灯塔在哪？", dialogue: [{ characterId: input.npc.id, text: "东边。" }] }] });
    const body = String(fetchMock.mock.calls[0][1]?.body);
    expect(body).toContain("灯塔在哪？"); expect(body).toContain("东边。"); expect(onDialogueReady).toHaveBeenCalled();
  });
  it("skips dialogue and world planning for a simple deterministic action with no NPC", async () => {
    const input = fixture(false); const fetchMock = mockChannels({ narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(fetchMock).toHaveBeenCalledTimes(1); expect(result.response.dialogue).toEqual([]);
  });
  it("repairs invalid dialogue once and counts both requests", async () => {
    const input = fixture();
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: "far-away", text: "来了。" }] }, { lines: [{ characterId: input.npc.id, text: "潮水退了再说。" }] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.response.dialogue?.[0].characterId).toBe(input.npc.id);
    expect(result.logs.filter(l => l.channel === "dialogue")).toHaveLength(2);
    expect(String(fetchMock.mock.calls[1][1]?.body)).toContain("对白重写要求");
  });
  it("retains narration with local dialogue fallback after two invalid dialogue responses", async () => {
    const input = fixture(); mockChannels({ dialogue: [{ foo: "bar" }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.dialogueFallback).toBe(true); expect(result.dialogueErrorType).toBe("schema_violation");
    expect(result.response.narration).toBe(NARRATION); expect(result.logs.filter(l => l.status === "error")).toHaveLength(2);
  });
  it("cancels while dialogue is running without starting dependent stages", async () => {
    const input = fixture(); const controller = new AbortController();
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      started(); init?.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), { once: true });
    })); vi.stubGlobal("fetch", fetchMock);
    const pending = aiService.generate({ ...input, signal: controller.signal });
    await ready; controller.abort(); await expect(pending).rejects.toMatchObject({ type: "aborted" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("does not accept state changes smuggled through narration", async () => {
    const input = fixture();
    const event = { type: "GOLD_CHANGED", actorId: input.player.id, payload: { currencyId: input.world.currencies[0].id, delta: 1, reason: "gift" }, reason: "gift", importance: 0.5 };
    mockChannels({ dialogue: [{ lines: [] }], narration: [{ narration: NARRATION, proposedEvents: [event] }, { narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.validated.proposedEvents).toEqual([]); expect(result.logs.filter(l => l.channel === "narration")).toHaveLength(2);
  });
  it("repairs a hard dialogue conflict and only reruns its dependent stages", async () => {
    const input = fixture();
    vi.mocked(validateCurrentTurnWithAgent).mockResolvedValueOnce({ findings: [{ severity: "hard", target: "dialogue", kind: "knowledge", detail: "NPC 不知道此事", evidence: "/entities/character/salt/knowledge = []" }] }).mockResolvedValueOnce({ findings: [] });
    const fetchMock = mockChannels({ dialogue: [
      { lines: [{ characterId: input.npc.id, text: "我知道内幕。" }], favorDelta: [{ characterId: input.npc.id, delta: 1, reason: "回应" }] },
      { lines: [{ characterId: input.npc.id, text: "这件事我不知道。" }] },
    ], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.response.dialogue?.[0].text).toBe("这件事我不知道。");
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(validateCurrentTurnWithAgent).toHaveBeenCalledTimes(2);
    expect(result.unresolvedWorldConflict).toBe(false);
    expect(result.worldValidationFindings).toHaveLength(1);
  });
  it("migrates old combined configurations onto the same independent Agent roles", async () => {
    const input = fixture(); const fetchMock = mockChannels({ dialogue: [{ lines: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate({ ...input, config: { ...input.config, narrativeMode: "combined" } });
    expect(fetchMock).toHaveBeenCalledTimes(3); expect(result.narrativeMode).toBe("agent");
  });
});
