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
  it("对话请求携带口语指导、角色个性与最近交谈，并保留独立角色边界", async () => {
    const input = fixture();
    input.npc.personality = "寡言的船匠，对熟人说话直接";
    input.action.parameters.message = "这东西还能修吗？";
    input.state.world.narrativeConfig.dialogueRatio = 0.8;
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "能，我先瞧瞧。" }] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate({ ...input, narrativeHistory: [{ turnId: "old", narration: "", eventTypes: [], targetCharacterIds: [input.npc.id], playerMessage: "你会修船吗？", dialogue: [{ characterId: input.npc.id, text: "会一点。" }] }] });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const system = body.messages.filter((message: { role: string }) => message.role === "system").map((message: { content: string }) => message.content).join("\n");
    const context = body.messages.find((message: { role: string }) => message.role === "user").content;
    expect(system).toContain("像这个人当面说话");
    expect(system).toContain("方言、粗口、现代网络词");
    expect(system).toContain("不能替玩家决定");
    expect(system).toContain("每人仍只返回一条台词");
    expect(context).toContain("寡言的船匠，对熟人说话直接");
    expect(context).toContain("你会修船吗？");
    expect(context).toContain("这东西还能修吗？");
    expect(result.response.dialogue?.[0].text).toBe("能，我先瞧瞧。");
    expect(result.logs[0].promptVersion).toBe("runtime-agent-v5/dialogue");
  });
  it("dialogue receives the world and current scene without exposing hidden story", async () => {
    const input = fixture();
    input.world.geography = "群岛与潮汐海峡";
    input.world.socialStructure = "船匠行会共同治理港口";
    input.world.locations[0].description = "铜钟下的修船工坊";
    input.world.locations[0].privateScene = { originId: input.world.locations[1].id, participantIds: [input.player.id, input.npc.id] };
    input.world.story = { premise: "隐秘幕后布局", centralConflict: "暗中争斗", canon: ["角色未知的密谋"], milestones: [] };
    input.world.lore.history = ["尚未公开的旧事"];
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "行，我先帮你看看。" }] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    await aiService.generate(input);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const system = body.messages.filter((message: { role: string }) => message.role === "system").map((message: { content: string }) => message.content).join("\n");
    const context = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
    expect(system).toContain("群岛与潮汐海峡");
    expect(system).toContain("船匠行会共同治理港口");
    expect(system).toContain("优先友好合作或提出可行替代");
    expect(system).toContain("确有风险、利益冲突或角色不愿意时可以拒绝");
    expect(system).toContain("其他人不能擅自闯入或插话");
    expect(system).not.toContain("角色未知的密谋");
    expect(system).not.toContain("尚未公开的旧事");
    expect(context.scene.location).toMatchObject({ name: input.world.locations[0].name, description: "铜钟下的修船工坊", privateScene: true });
  });
  it("exposes an agreed private-scene choice without moving anyone before the player clicks", async () => {
    const input = fixture();
    input.action.parameters.message = "我们到旁边的房间单独聊聊？";
    const choice = { id: "private-room", text: "一起去旁边的房间", action: { type: "private_scene", actorId: input.player.id, targetIds: [input.npc.id], parameters: { name: "旁边的房间" } } };
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "好，去旁边谈。" }], suggestedChoices: [choice] }], interaction: [{ proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const originalLocation = input.player.locationId;
    const result = await aiService.generate(input);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(JSON.stringify(body.messages)).toContain("private_scene");
    expect(result.response.suggestedChoices).toEqual([choice]);
    expect(input.player.locationId).toBe(originalLocation);
    expect(input.npc.locationId).toBe(originalLocation);
  });
  it("sends each role's configured output limit through the Agent runtime", async () => {
    const input = fixture();
    input.config.taskMaxOutputTokens = { dialogue: 5000, interaction: 12000, narration: 9000 };
    input.config.agentConfig = { maxTotalTokens: 128000 };
    const fetchMock = mockChannels({ dialogue: [{ lines: [] }], interaction: [{ proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    await aiService.generate(input);
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
    expect(bodies.map(body => [channelOf(body.messages), body.max_tokens])).toEqual([
      ["dialogue", 5000], ["interaction", 12000], ["narration", 9000],
    ]);
  });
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
  it("includes untargeted exchanges spoken by this NPC while excluding other NPC lines", async () => {
    const input = fixture();
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "明白了。" }] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    await aiService.generate({ ...input, narrativeHistory: [
      { turnId: "old-1", narration: "", eventTypes: [], targetCharacterIds: [], playerMessage: "附近有什么？", dialogue: [{ characterId: input.npc.id, text: "东边有灯塔。" }, { characterId: "other", text: "这是别人说的话。" }] },
      { turnId: "old-2", narration: "", eventTypes: [], targetCharacterIds: [], playerMessage: "别人听见的秘密", dialogue: [{ characterId: "other", text: "我听见了。" }] },
    ] });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    const context = JSON.parse(body.messages.find((m: { role: string }) => m.role === "user").content);
    expect(context.data.conversation).toEqual([{ playerMessage: "附近有什么？", dialogue: [{ characterId: input.npc.id, text: "东边有灯塔。" }] }]);
    expect(JSON.stringify(context.data.conversation)).not.toContain("别人听见的秘密");
  });
  it.each([true, false])("保留已有台词并在没有有效台词时兜底（有台词：%s）", async (hasLine) => {
    const input = fixture();
    const other = createNpcCharacter(input.world, "main", { id: "other", name: "船员", locationId: input.player.locationId });
    input.state.characters.set(other.id, other);
    input.state.world.narrativeConfig.dialogueRatio = 1;
    input.action.targetIds = [];
    input.config.agentConfig = { maxStepsPerAgent: 1 };
    const text = "那就一起去看看。";
    const fetchMock = mockChannels({ dialogue: [
      { lines: hasLine ? [{ characterId: input.npc.id, text }] : [], favorDelta: [{ characterId: input.npc.id, delta: 1, reason: "回应" }] },
      { invalid: true },
    ], interaction: [{ proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.dialogueErrorType).toBe("agent_budget");
    expect(result.dialogueFallback).toBe(!hasLine);
    expect(result.response.dialogue).toEqual(hasLine ? [{ characterId: input.npc.id, text }] : []);
    const interaction = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body))).find(body => channelOf(body.messages) === "interaction");
    expect(JSON.parse(interaction.messages.find((m: { role: string }) => m.role === "user").content).data.dialogue).toEqual(result.response.dialogue);
    expect(result.validated.proposedEvents.some(event => event.type === "FAVORABILITY_CHANGED")).toBe(hasLine);
  });
  it.each([2, 3])("简单行动的 %i 次请求额度可生成对白和旁白", async maxRequests => {
    const input = fixture();
    input.action = { ...input.action, type: "wait", targetIds: [], parameters: {} };
    input.config.agentConfig = { maxRequests };
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "风停了。" }] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.response.dialogue?.[0].text).toBe("风停了。");
    expect(result.dialogueFallback).toBe(false);
    expect(fetchMock.mock.calls.map(call => channelOf(JSON.parse(String(call[1]?.body)).messages))).toEqual(["dialogue", "narration"]);
  });
  it("额度只够旁白时对未生成的对白启用本地兜底", async () => {
    const input = fixture();
    input.action = { ...input.action, type: "wait", targetIds: [], parameters: {} };
    input.config.agentConfig = { maxRequests: 1 };
    mockChannels({ narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.dialogueFallback).toBe(true);
    expect(result.dialogueErrorType).toBe("agent_budget");
    expect(result.response.narration).toBe(NARRATION);
  });
  it("三次请求额度可完成不需额外校验的对白、规划与旁白", async () => {
    const input = fixture();
    input.config.agentConfig = { maxRequests: 3 };
    const fetchMock = mockChannels({ dialogue: [{ lines: [{ characterId: input.npc.id, text: "风停了。" }] }], interaction: [{ proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.response.dialogue?.[0].text).toBe("风停了。");
    expect(fetchMock.mock.calls.map(call => channelOf(JSON.parse(String(call[1]?.body)).messages))).toEqual(["dialogue", "interaction", "narration"]);
  });
  it("后续角色格式错误时保留先前台词与相应后果", async () => {
    const input = fixture();
    const other = createNpcCharacter(input.world, "main", { id: "other", name: "船员", locationId: input.player.locationId });
    input.state.characters.set(other.id, other);
    input.state.world.narrativeConfig.dialogueRatio = 1;
    input.action.targetIds = [];
    const line = { characterId: input.npc.id, text: "我先去看看。" };
    const fetchMock = mockChannels({ dialogue: [{ lines: [line], favorDelta: [{ characterId: input.npc.id, delta: 1, reason: "回应" }] }, { invalid: true }, { invalid: true }], interaction: [{ proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate(input);
    expect(result.dialogueFallback).toBe(false);
    expect(result.dialogueErrorType).toBe("schema_violation");
    expect(result.response.dialogue).toEqual([line]);
    expect(result.validated.proposedEvents.some(event => event.type === "FAVORABILITY_CHANGED")).toBe(true);
    const interaction = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body))).find(body => channelOf(body.messages) === "interaction");
    expect(JSON.parse(interaction.messages.find((m: { role: string }) => m.role === "user").content).data.dialogue).toEqual([line]);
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
  it("keeps validated dialogue and sanitized choices when a narration repair adds foreign fields", async () => {
    const input = fixture();
    const accepted = [{ characterId: input.npc.id, text: "等潮水退了再走。" }];
    const choice = { id: "move", text: "前往码头", action: { type: "move", actorId: input.player.id, parameters: { toLocationId: input.world.locations[1].id } } };
    vi.mocked(validateCurrentTurnWithAgent).mockResolvedValueOnce({ findings: [{ severity: "hard", target: "narration", kind: "history", detail: "只修正旁白", evidence: "/current/player/alive = true" }] }).mockResolvedValueOnce({ findings: [] });
    mockChannels({ dialogue: [{ lines: accepted, suggestedChoices: [choice] }], narration: [
      { narration: NARRATION, proposedEvents: [], continuityNotes: [{ subjectIds: [], claim: "此前情况" }] },
      { narration: NARRATION + "木门合上了。", proposedEvents: [], dialogue: [{ characterId: input.player.id, text: "替玩家作出决定。" }], suggestedChoices: [{ id: "bad", text: "未经校验", action: { type: "arbitrary", actorId: input.player.id } }], favorDelta: [{ characterId: input.npc.id, delta: 100 }] },
    ] });
    const result = await aiService.generate(input);
    expect(result.response.narration).toContain("木门合上了");
    expect(result.response.dialogue).toEqual(accepted);
    expect(result.response.suggestedChoices).toEqual([expect.objectContaining({ id: "move", text: "前往码头" })]);
    expect(result.response.favorDelta).toBeUndefined();
    expect(result.validated.proposedEvents).toEqual([]);
    expect(result.unresolvedWorldConflict).toBe(false);
  });
  it.each([undefined, 0])("routes an interaction finding to its planner when NPC agency returns no proposals (index %s)", async proposalIndex => {
    const input = fixture(); input.world.narrativeConfig.npcAgency = { enabled: true, maxNpcActorsPerTurn: 1 }; input.world.narrativeConfig.npcProactivity = 1;
    const event = { type: "GOLD_CHANGED", actorId: input.player.id, payload: { currencyId: input.world.currencies[0].id, delta: 1, reason: "赠予" }, reason: "赠予", importance: 0.3 };
    vi.mocked(validateCurrentTurnWithAgent).mockResolvedValueOnce({ findings: [{ severity: "hard", target: "proposal", kind: "cause", detail: "互动奖励缺少来源", evidence: "/current/player/alive = true", proposalIndex }] }).mockResolvedValueOnce({ findings: [] });
    const fetchMock = mockChannels({ npcAgency: [{ narration: "", proposedEvents: [] }], dialogue: [{ lines: [] }], interaction: [{ proposedEvents: [event] }, { proposedEvents: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    await aiService.generate({ ...input, prepareProposals: () => ({ id: "draft", baseSeq: input.state.lastEventSeq, state: input.state, events: [] }), discardPreparedProposals: vi.fn() });
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
    expect(bodies.filter(body => channelOf(body.messages) === "npcAgency")).toHaveLength(1);
    expect(bodies.filter(body => channelOf(body.messages) === "dialogue")).toHaveLength(1);
    const plans = bodies.filter(body => channelOf(body.messages) === "interaction");
    expect(plans).toHaveLength(2);
    expect(JSON.parse(plans[1].messages.find((m: { role: string }) => m.role === "user").content).repairFeedback).toContain("互动奖励缺少来源");
  });
  it.each(["npcAgency", "interaction", "dialogue"] as const)("routes mixed-origin proposal findings back to %s", async owner => {
    const input = fixture(); input.world.narrativeConfig.npcAgency = { enabled: true, maxNpcActorsPerTurn: 1 }; input.world.narrativeConfig.npcProactivity = 1;
    const npcEvent = { type: "CHARACTER_TALKED", actorId: input.npc.id, targetIds: [input.player.id], payload: { characterId: input.npc.id, topic: "潮汐", message: "晚潮快来了。" }, reason: "搭话", importance: 0.2 };
    const interactionEvent = { type: "GOLD_CHANGED", actorId: input.player.id, payload: { currencyId: input.world.currencies[0].id, delta: 1, reason: "赠予" }, reason: "赠予", importance: 0.3 };
    const origins = ["npcAgency", "interaction", "dialogue"] as const;
    vi.mocked(validateCurrentTurnWithAgent).mockResolvedValueOnce({ findings: [{ severity: "hard", target: "proposal", kind: "cause", detail: `请修正 ${owner} 后果`, evidence: "/current/player/alive = true", proposalIndex: origins.indexOf(owner) }] }).mockResolvedValueOnce({ findings: [] });
    const fetchMock = mockChannels({ npcAgency: [{ narration: "", proposedEvents: [npcEvent] }], dialogue: [{ lines: [], favorDelta: [{ characterId: input.npc.id, delta: 1, reason: "回应" }] }], interaction: [{ proposedEvents: [interactionEvent] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate({ ...input, prepareProposals: () => ({ id: "draft", baseSeq: input.state.lastEventSeq, state: input.state, events: [] }), discardPreparedProposals: vi.fn() });
    const bodies = fetchMock.mock.calls.map(call => JSON.parse(String(call[1]?.body)));
    const ownerCalls = bodies.filter(body => channelOf(body.messages) === owner);
    expect(ownerCalls).toHaveLength(2);
    const repairInput = JSON.parse(ownerCalls[1].messages.find((m: { role: string }) => m.role === "user").content);
    if (owner === "interaction") expect(repairInput.repairFeedback).toContain(`请修正 ${owner} 后果`);
    else {
      expect(repairInput.repairFeedback).toContain("当前角色可见证据");
      expect(repairInput.repairFeedback).not.toContain(`请修正 ${owner} 后果`);
    }
    expect(bodies.filter(body => channelOf(body.messages) === "npcAgency")).toHaveLength(owner === "npcAgency" ? 2 : 1);
    expect(bodies.filter(body => channelOf(body.messages) === "dialogue")).toHaveLength(owner === "interaction" ? 1 : 2);
    expect(vi.mocked(validateCurrentTurnWithAgent).mock.calls[0][0].proposalOrigins).toEqual(origins);
    expect(result.unresolvedWorldConflict).toBe(false);
  });
  it("migrates old combined configurations onto the same independent Agent roles", async () => {
    const input = fixture(); const fetchMock = mockChannels({ dialogue: [{ lines: [] }], narration: [{ narration: NARRATION, proposedEvents: [] }] });
    const result = await aiService.generate({ ...input, config: { ...input.config, narrativeMode: "combined" } });
    expect(fetchMock).toHaveBeenCalledTimes(3); expect(result.narrativeMode).toBe("agent");
  });
});
