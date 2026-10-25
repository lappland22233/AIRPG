import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { aiService, resetAiSessionStateForTests } from "@/modules/ai/ai-service";
import { contextCache } from "@/modules/ai/cache-manager";
import { createEmptyState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, CharacterState, GameAction, GameState, WorldDefinition } from "@/types";

const NARRATION =
  "老盐把腌好的鱼一条条搬上码头，木箱在水汽里发黑。他抬脚踢开挡路的缆绳，又弯腰把秤砣挂回钩上。远处传来铁链拖过石板的声响，雾里的灯闪了一下。";

function baseConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    id: "cfg-split",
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
      id: "p1",
      providerId: "openai-compatible",
      modelName: "gpt-test",
      supportsJsonMode: true,
      supportsPromptCaching: "unknown",
      supportsStreaming: true,
      currency: "USD",
    },
    cacheConfig: { supportsCaching: "unknown" },
    narrativeMode: "split",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function makeState(withNpc: boolean): {
  world: WorldDefinition;
  state: GameState;
  player: CharacterState;
  npc?: CharacterState;
  far?: CharacterState;
} {
  const world = testWorld();
  const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "旅者", startLocationId: world.locations[0].id });
  player.timelineId = "main";
  state.characters.set(player.id, player);
  if (!withNpc) return { world, state, player };

  const npc = createNpcCharacter(world, "main", {
    id: "npc-salt",
    name: "老盐",
    locationId: player.locationId,
    personality: "说话短，爱用潮水打比方",
  });
  state.characters.set(npc.id, npc);
  const far = createNpcCharacter(world, "main", {
    id: "npc-far",
    name: "远方的人",
    locationId: world.locations[1].id,
  });
  state.characters.set(far.id, far);
  return { world, state, player, npc, far };
}

function actionOf(playerId: string): GameAction {
  return {
    id: "act-split",
    turnId: "turn-split",
    type: "talk",
    actorId: playerId,
    targetIds: [],
    parameters: { topic: "海雾" },
    source: "player",
    createdAt: Date.now(),
    rulesetVersion: 1,
  };
}

/** 按调用顺序返回 payload；超出长度时重复最后一个 */
function queueResponses(payloads: unknown[]) {
  let index = 0;
  const fn = vi.fn(async () => {
    const payload = payloads[Math.min(index, payloads.length - 1)];
    index += 1;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(payload) } }],
        usage: { prompt_tokens: 120, completion_tokens: 40 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function bodyOf(call: unknown): { messages: Array<{ role: string; content: string }>; stream: boolean } {
  const init = (call as [string, { body: string }])[1];
  return JSON.parse(init.body) as { messages: Array<{ role: string; content: string }>; stream: boolean };
}

beforeEach(async () => {
  await resetDatabase();
  resetAiSessionStateForTests();
  contextCache.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("双通道生成（默认 split）", () => {
  it("先旁白、后对白：两次调用、两条日志、对白不复述旁白", async () => {
    const { state, player, npc } = makeState(true);
    const fetchMock = queueResponses([
      { narration: NARRATION, proposedEvents: [] },
      {
        lines: [{ characterId: npc!.id, text: "今天潮水不错。", emotion: "平静" }],
        favorDelta: [{ characterId: npc!.id, delta: 3, reason: "搭话" }],
      },
    ]);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id),
      config: baseConfig(),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(fetchMock.mock.calls.length).toBe(2);
    expect(result.narrativeMode).toBe("split");
    expect(result.response.narration).toContain("老盐");
    expect(result.response.dialogue).toEqual([{ characterId: npc!.id, text: "今天潮水不错。", emotion: "平静" }]);
    expect(result.response.favorDelta?.[0]).toMatchObject({ characterId: npc!.id, delta: 3 });
    expect(result.dialogueFallback).toBe(false);
    expect(result.logs.map((log) => log.channel)).toEqual(["narration", "dialogue"]);
    expect(result.logs.map((log) => log.promptVersion)).toEqual(["narration-v2", "dialogue-v2"]);
    // 第二次请求是「对白通道」：system 里是 lines Schema，不是事件协议
    const second = bodyOf(fetchMock.mock.calls[1]);
    expect(second.messages[0].content).toContain("扮演者");
    expect(second.messages[0].content).toContain("lines");
    expect(second.messages[0].content).not.toContain("proposedEvents");
  });

  it("场景无存活 NPC：跳过对白调用，只产生一条旁白日志", async () => {
    const { state, player } = makeState(false);
    const fetchMock = queueResponses([{ narration: NARRATION, proposedEvents: [] }]);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id),
      config: baseConfig(),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0].channel).toBe("narration");
    expect(result.response.dialogue).toEqual([]);
    expect(result.dialogueFallback).toBe(false);
  });

  it("对白解析失败：旁白保留，对白标记 fallback 并写失败日志", async () => {
    const { state, player, npc } = makeState(true);
    expect(npc).toBeDefined();
    const fetchMock = queueResponses([{ narration: NARRATION, proposedEvents: [] }, { foo: "bar" }]);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id),
      config: baseConfig(),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    // 旁白 1 次 + 对白 2 次（解析失败后重写一次仍失败）
    expect(fetchMock.mock.calls.length).toBe(3);
    expect(result.response.narration).toBe(NARRATION);
    expect(result.response.dialogue).toEqual([]);
    expect(result.dialogueFallback).toBe(true);
    expect(result.dialogueErrorType).toBe("schema_violation");
    expect(result.logs).toHaveLength(2);
    expect(result.logs[1].channel).toBe("dialogue");
    expect(result.logs[1].status).toBe("error");
  });

  it("对白引用了不在场角色：用拒绝原因重写一次，第二轮台词被采用", async () => {
    const { state, player, npc, far } = makeState(true);
    const fetchMock = queueResponses([
      { narration: NARRATION, proposedEvents: [] },
      { lines: [{ characterId: far!.id, text: "隔着半座港喊话。" }] },
      { lines: [{ characterId: npc!.id, text: "潮水退了再说。" }] },
    ]);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id),
      config: baseConfig(),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(fetchMock.mock.calls.length).toBe(3);
    expect(result.response.dialogue).toEqual([{ characterId: npc!.id, text: "潮水退了再说。" }]);
    expect(result.dialogueFallback).toBe(false);
    // 重写请求带上了具体拒绝原因
    const retryBody = bodyOf(fetchMock.mock.calls[2]);
    expect(retryBody.messages[retryBody.messages.length - 1].content).toContain("对白重写要求");
  });

  it("单次模式仍是一次调用（设置页回退开关）", async () => {
    const { state, player, npc } = makeState(true);
    const fetchMock = queueResponses([
      {
        narration: NARRATION,
        dialogue: [{ characterId: npc!.id, text: "今天潮水不错。" }],
        proposedEvents: [],
        favorDelta: [{ characterId: npc!.id, delta: 2, reason: "搭话" }],
      },
    ]);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id),
      config: baseConfig({ narrativeMode: "combined" }),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(fetchMock.mock.calls.length).toBe(1);
    expect(result.narrativeMode).toBe("combined");
    expect(result.logs).toHaveLength(1);
    expect(result.logs[0].channel).toBe("combined");
    expect(result.response.dialogue?.[0].text).toBe("今天潮水不错。");
  });
});
