import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { estimateTokens } from "@/modules/ai/context-builder";
import { generateRoleplay } from "@/modules/ai/roleplay-service";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { createEmptyState } from "@/modules/engine/game-state";
import { agentConfig, response } from "@/tests/helpers/agent-test-utils";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { NarrativeEntry } from "@/types";
import { stableStringify } from "@/utils/stable-stringify";

function sceneFixture() {
  const world = testWorld();
  world.godMode = { enabled: false, directives: "港口近日没有客船。" };
  const state = createEmptyState(world, "roleplay-test");
  const [start, destination] = state.world.locations;
  const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: start.id });
  const guard = createNpcCharacter(world, state.timelineId, {
    id: "guard", name: "阿舟", locationId: start.id, personality: "遇到生客时言简意赅。",
  });
  const host = createNpcCharacter(world, state.timelineId, { id: "host", name: "白露", locationId: destination.id });
  for (const character of [player, guard, host]) state.characters.set(character.id, character);
  const request = { state, turnId: "roleplay-1", message: "我朝阿舟挥手。\n「你在等船吗？」", config: agentConfig(), history: [] as NarrativeEntry[] };
  return { request, start, destination, player, guard, host };
}

function entry(request: ReturnType<typeof sceneFixture>["request"], locationId: string, narration: string): NarrativeEntry {
  const { state, turnId } = request;
  return { id: "previous", worldId: state.worldId, timelineId: state.timelineId, turnId, seq: 1, locationId,
    narration, dialogue: [], eventIds: [], createdAt: 1 };
}

beforeEach(resetDatabase);
afterEach(() => vi.unstubAllGlobals());

describe("纯角色扮演生成", () => {
  it("在单次无工具请求中带入世界、在场人物和前情，只返回有效场内叙事", async () => {
    const { request, start, destination, player, guard, host } = sceneFixture();
    request.config.taskModels = { narration: "roleplay-test-model" };
    request.history.push(entry(request, destination.id, "上次离开前，白露收起了灯。"), entry(request, start.id, "阿舟在门边停下脚步。"));
    const fetchMock = vi.fn((_url: unknown, _init: RequestInit) => Promise.resolve(response({
      narration: "阿舟把空缆绳搭在木桩上。",
      dialogue: [
        { characterId: player.id, text: "我先走了。" },
        { characterId: host.id, text: "等等我。" },
        { characterId: "made-up", text: "让我来。" },
        { characterId: guard.id, text: "[OOC] 掷骰 17" },
        { characterId: guard.id, text: "今晚不会有船。" },
        { characterId: guard.id, text: "别在这儿等了。" },
      ],
      proposedEvents: [{ type: "PLAYER_MOVED" }],
      suggestedChoices: [{ text: "继续" }],
    })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateRoleplay(request)).resolves.toEqual({
      narration: "阿舟把空缆绳搭在木桩上。", dialogue: [{ characterId: guard.id, text: "今晚不会有船。" }],
      source: "ai", locationId: start.id,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    expect(body).toMatchObject({ model: "roleplay-test-model", stream: false });
    expect(body).not.toHaveProperty("tools");
    expect(body.messages).toHaveLength(2);
    const context = JSON.parse(body.messages[1].content);
    expect(context).toMatchObject({
      setting: { authorGuidance: "港口近日没有客船。" },
      location: { id: start.id },
      present: [{ id: guard.id, personality: "遇到生客时言简意赅。" }],
      recentScenes: [{ locationId: destination.id }, { locationId: start.id }],
      playerMessage: request.message,
    });
    expect(context.player).not.toHaveProperty("hp");
    expect(await requestLogsRepository.byTimeline(request.state.timelineId))
      .toMatchObject([{ channel: "narration", promptVersion: "roleplay-v1", status: "success", toolCalls: 0 }]);
  });

  it("只在玩家行动允许时切换到已知场景，并在后续轮次保留新地点", async () => {
    const { request, start, destination, player, guard, host } = sceneFixture();
    const fetchMock = vi.fn((_url: unknown, _init: RequestInit) => Promise.resolve(response({
      narration: "白露听见脚步声，转过身。", locationId: destination.id,
      dialogue: [{ characterId: guard.id, text: "晚点见。" }, { characterId: host.id, text: "你来了。" }],
    })));
    vi.stubGlobal("fetch", fetchMock);

    const moved = await generateRoleplay({ ...request, message: `我来到${destination.name}。` });
    expect(moved).toMatchObject({ source: "ai", locationId: destination.id, sceneTitle: destination.name,
      dialogue: [{ characterId: host.id, text: "你来了。" }] });
    expect(player.locationId).toBe(start.id);
    const continued = await generateRoleplay({ ...request, history: [entry(request, destination.id, moved.narration)], message: "「你好。」" });
    expect(continued).toMatchObject({ source: "ai", locationId: destination.id, dialogue: [{ characterId: host.id }] });
    expect(continued.sceneTitle).toBeUndefined();
    const unsolicited = await generateRoleplay({ ...request, message: `「${destination.name}在哪？」` });
    expect(unsolicited).toMatchObject({ source: "local", locationId: start.id });
  });

  it("拒绝结算文案和代替玩家决策的旁白，接受修正后的场内内容", async () => {
    const { request } = sceneFixture();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ narration: "你答应了他的条件。检定成功。", dialogue: [] }))
      .mockResolvedValueOnce(response({ narration: "阿舟把手停在门闩上，等着答复。", dialogue: [] }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateRoleplay(request)).resolves.toMatchObject({ source: "ai", narration: "阿舟把手停在门闩上，等着答复。" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    "我问：怎么走到港口码头？",
    "我不去港口码头",
    "我打算明天去港口码头",
    "我走到港口码头吗？",
  ])("离线时不把「%s」当作已经抵达", async (message) => {
    const { request, start } = sceneFixture();
    const reply = await generateRoleplay({ ...request, config: null, message });
    expect(reply).toMatchObject({ source: "local", locationId: start.id });
    expect(reply.sceneTitle).toBeUndefined();
  });

  it("仅缩短历史仍超出模型窗口时压缩场景资料，保留玩家原话", async () => {
    const { request, start, guard } = sceneFixture();
    request.config.modelProfile.contextWindow = 1800;
    request.config.maxOutputTokens = 150;
    request.history.push(entry(request, start.id, "此前的叙事。".repeat(200)));
    for (let i = 0; i < 8; i++) {
      const npc = createNpcCharacter(request.state.world, request.state.timelineId, {
        id: `neighbor-${i}`, name: `居民${i}`, locationId: start.id, description: "住在港口附近的居民。".repeat(80),
      });
      request.state.characters.set(npc.id, npc);
    }
    const fetchMock = vi.fn((_url: unknown, _init: RequestInit) => Promise.resolve(response({
      narration: "阿舟朝泊位望了一眼。", dialogue: [{ characterId: guard.id, text: "今天不用等了。" }],
    })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(generateRoleplay(request)).resolves.toMatchObject({ source: "ai" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { messages } = JSON.parse(String(fetchMock.mock.calls[0][1].body));
    const context = JSON.parse(messages[1].content);
    expect(context).toMatchObject({ playerMessage: request.message, recentScenes: [], location: { id: start.id } });
    expect(context.present[0]).toMatchObject({ id: guard.id, personality: guard.personality });
    expect(context.present[0]).not.toHaveProperty("description");
    expect(estimateTokens(stableStringify({ messages, tools: [] })) + request.config.maxOutputTokens)
      .toBeLessThanOrEqual(request.config.modelProfile.contextWindow);
  });

  it("无配置或模型失败时保留场内回应，取消时丢弃本轮", async () => {
    const { request, start, destination, guard } = sceneFixture();
    const fetchMock = vi.fn(() => Promise.resolve(new Response("unavailable", { status: 503 })));
    vi.stubGlobal("fetch", fetchMock);
    await expect(generateRoleplay({ ...request, config: null, message: `我来到${destination.name}。` }))
      .resolves.toMatchObject({ source: "local", locationId: destination.id });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(generateRoleplay(request)).resolves.toMatchObject({ source: "local", locationId: start.id,
      dialogue: [{ characterId: guard.id, text: "我听着。" }] });

    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_url: unknown, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      controller.abort();
    })));
    await expect(generateRoleplay({ ...request, signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});
