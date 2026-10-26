import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { aiService, resetAiSessionStateForTests } from "@/modules/ai/ai-service";
import { contextCache } from "@/modules/ai/cache-manager";
import { createEmptyState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, CharacterState, GameAction, GameState, WorldDefinition } from "@/types";

// Keep provider-call ordering assertions focused on split generation; the
// independent verifier is covered separately.
vi.mock("@/modules/ai/world-validation-agent", () => ({
  validateCurrentTurnWithAgent: vi.fn(async () => ({ findings: [] })),
}));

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

function actionOf(playerId: string, targetId?: string, message?: string): GameAction {
  return {
    id: "act-split",
    turnId: "turn-split",
    type: "talk",
    actorId: playerId,
    targetIds: targetId ? [targetId] : [],
    parameters: { topic: "海雾", ...(message ? { message } : {}) },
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
  it("先对白再旁白：两次分通道调用、对白通过校验后立即回传", async () => {
    const { state, player, npc } = makeState(true);
    const fetchMock = queueResponses([
      {
        lines: [{ characterId: npc!.id, text: "今天潮水不错。", emotion: "平静" }],
        favorDelta: [{ characterId: npc!.id, delta: 3, reason: "搭话" }],
        suggestedChoices: [{ id: "invite", text: "邀请老盐同行", action: { type: "recruit_companion", actorId: player.id, targetIds: [npc!.id], parameters: { characterId: npc!.id } } }],
      },
      { narration: NARRATION, proposedEvents: [] },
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
    expect(result.response.suggestedChoices).toEqual([{
      id: "invite", text: "邀请老盐同行", action: { type: "recruit_companion", actorId: player.id, targetIds: [npc!.id], parameters: { characterId: npc!.id } },
    }]);
    expect(result.dialogueFallback).toBe(false);
    expect(result.logs.map((log) => log.channel)).toEqual(["dialogue", "narration"]);
    expect(result.logs.map((log) => log.promptVersion)).toEqual(["dialogue-v3", "narration-v2"]);
    // 第一请求先产出 NPC 回应；第二请求才进入旁白/事件提议通道。
    const first = bodyOf(fetchMock.mock.calls[0]);
    expect(first.messages[0].content).toContain("扮演者");
    expect(first.messages[0].content).toContain("lines");
    expect(first.messages[0].content).not.toContain("proposedEvents");
    expect(first.messages[0].content).toContain("内置行动工具");
    expect(bodyOf(fetchMock.mock.calls[1]).messages[0].content).toContain("镜头叙述者");
  });

  it("先完成对白 agent，再启动旁白，并带入同一 NPC 的多轮交谈记录", async () => {
    const { state, player, npc } = makeState(true);
    let narrationFinished = false;
    let dialogueFinishedFirst = false;
    const response = (payload: unknown): Response => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 80, completion_tokens: 20 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const systems = body.messages.filter((message) => message.role === "system").map((message) => message.content);
      const system = systems.join("\n");
      if (system.includes("镜头叙述者")) {
        expect(dialogueFinishedFirst).toBe(true);
        narrationFinished = true;
        return response({ narration: NARRATION, proposedEvents: [] });
      }
      if (system.includes("交谈行动规划 agent")) {
        return response({ proposedEvents: [], suggestedChoices: [] });
      }
      const userPrompt = body.messages.filter((message) => message.role === "user").map((message) => message.content).join("\n");
      expect(userPrompt).toContain("玩家：上次说的灯塔线索是什么？");
      expect(userPrompt).toContain("老盐：潮水退了再去看灯塔。");
      expect(userPrompt).toContain("你现在愿意和我同行吗？");
      return response({ lines: [{ characterId: npc!.id, text: "你把话说清楚，我可以考虑。" }] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id, npc!.id, "你现在愿意和我同行吗？"),
      config: baseConfig(),
      narrativeHistory: [{
        turnId: "turn-before", narration: "", eventTypes: [], targetCharacterIds: [npc!.id],
        playerMessage: "上次说的灯塔线索是什么？",
        dialogue: [{ characterId: npc!.id, text: "潮水退了再去看灯塔。" }],
      }],
      onDialogueReady: () => { dialogueFinishedFirst = !narrationFinished; },
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(dialogueFinishedFirst).toBe(true);
    const systems = fetchMock.mock.calls.map((call) => bodyOf(call).messages.filter((message) => message.role === "system").map((message) => message.content).join("\n"));
    expect(systems.filter((system) => system.includes("交谈行动规划 agent"))).toHaveLength(1);
    expect(systems.filter((system) => system.includes("扮演者"))).toHaveLength(1);
    expect(systems.at(-1)).toContain("镜头叙述者");
    expect(result.response.dialogue?.[0].text).toBe("你把话说清楚，我可以考虑。");
  });

  it("把本地检测到的叙述冲突保存在旁白请求诊断中", async () => {
    const { world, state, player } = makeState(true);
    const itemId = world.items[0].id;
    queueResponses([
      { lines: [] },
      {
        narration: NARRATION,
        proposedEvents: [{ type: "ITEM_CONSUMED", actorId: player.id, targetIds: [], payload: { itemId, quantity: 1 }, reason: "叙述声称使用药剂", importance: 0.5 }],
      },
    ]);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id),
      config: baseConfig(),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(result.conflicts.conflicts.some((conflict) => conflict.kind === "item_not_owned")).toBe(true);
    expect(result.log.diagnostics?.narrativeConflicts).toContainEqual(expect.objectContaining({
      turnId: "turn-split", kind: "item_not_owned", action: "reject",
    }));
  });

  it("取消对白或交互规划后不再启动旁白请求", async () => {
    const { state, player, npc } = makeState(true);
    const controller = new AbortController();
    const requestedChannels: string[] = [];
    let resolveBothStarted!: () => void;
    const bothStarted = new Promise<void>((resolve) => { resolveBothStarted = resolve; });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const system = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      requestedChannels.push(system.includes("交谈行动规划 agent") ? "interaction" : system.includes("镜头叙述者") ? "narration" : "dialogue");
      if (new Set(requestedChannels).size >= 2) resolveBothStarted();
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (signal?.aborted) reject(new DOMException("The operation was aborted", "AbortError"));
        else signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const pending = aiService.generate({
      state,
      action: actionOf(player.id, npc!.id, "你愿意和我同行吗？"),
      config: baseConfig(),
      signal: controller.signal,
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });
    await bothStarted;
    controller.abort();

    await expect(pending).rejects.toMatchObject({ type: "aborted" });
    expect(requestedChannels).toHaveLength(2);
    expect(requestedChannels).not.toContain("narration");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("交互和旁白 agent 提出相同事件时只保留一份", async () => {
    const { world, state, player, npc } = makeState(true);
    const itemId = world.items[0].id;
    const proposal = {
      type: "ITEM_ACQUIRED",
      actorId: player.id,
      targetIds: [],
      payload: { itemId, quantity: 1 },
      reason: "NPC 送出一份药剂",
      importance: 0.5,
    };
    const response = (payload: unknown): Response => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) } }], usage: { prompt_tokens: 80, completion_tokens: 20 },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const system = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      if (system.includes("交谈行动规划 agent")) {
        return response({ proposedEvents: [proposal], suggestedChoices: [] });
      }
      if (system.includes("镜头叙述者")) {
        return response({ narration: NARRATION, proposedEvents: [{ ...proposal, reason: "叙事 agent 重复提出礼物", importance: 0.8 }] });
      }
      return response({ lines: [] });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await aiService.generate({
      state,
      action: actionOf(player.id, npc!.id, "请把那份药剂给我。"),
      config: baseConfig(),
      retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
    });

    expect(result.response.proposedEvents.filter((event) => event.type === "ITEM_ACQUIRED")).toHaveLength(1);
    expect(result.validated.proposedEvents.filter((event) => event.type === "ITEM_ACQUIRED")).toHaveLength(1);
    expect(result.log.diagnostics?.localParse).toContain("移除了 1 条重复事件提议");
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
    const fetchMock = queueResponses([{ foo: "bar" }, { foo: "bar" }, { narration: NARRATION, proposedEvents: [] }]);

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
    expect(result.logs[0].channel).toBe("dialogue");
    expect(result.logs[0].status).toBe("error");
  });

  it("对白引用了不在场角色：用拒绝原因重写一次，第二轮台词被采用", async () => {
    const { state, player, npc, far } = makeState(true);
    const fetchMock = queueResponses([
      { lines: [{ characterId: far!.id, text: "隔着半座港喊话。" }] },
      { lines: [{ characterId: npc!.id, text: "潮水退了再说。" }] },
      { narration: NARRATION, proposedEvents: [] },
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
    const retryBody = bodyOf(fetchMock.mock.calls[1]);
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
