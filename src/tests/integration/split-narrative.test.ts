import { channelOf, response } from "@/tests/helpers/agent-test-utils";
/**
 * 双通道叙事在游戏 Store 的接线（集成）：
 * 1. 默认 split：旁白与对白分别来自两次调用，favorDelta 由对白通道落地；
 * 2. NarrativeEntry.eventTypes 随条目持久化（重复/停滞检测的输入）；
 * 3. 对白通道失败：旁白保留、对白本地兜底、只提示一次 warning。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { favorabilityOf } from "@/modules/relations/favorability";
import { resetAiSessionStateForTests } from "@/modules/ai/ai-service";
import { validateProposals } from "@/modules/ai/output-validator";
import { aiService } from "@/modules/ai/ai-service";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, WorldDefinition } from "@/types";

const NARRATION =
  "老盐把腌好的鱼一条条搬上码头，木箱在水汽里发黑。他抬脚踢开挡路的缆绳，又弯腰把秤砣挂回钩上。";

let world: WorldDefinition;
let runtime: GameRuntime;
let timelineId: string;

function baseConfig(): AiConfig {
  return {
    id: "cfg-split-store",
    worldId: world.id,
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
  };
}

function stubChannelResponses(responses: Partial<Record<"dialogue" | "interaction" | "narration" | "npcAgency", unknown[]>>): void {
  const indexes: Record<"dialogue" | "interaction" | "narration" | "npcAgency", number> = { dialogue: 0, interaction: 0, narration: 0, npcAgency: 0 };
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const system = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      const detected = channelOf(body.messages);
      const channel = (detected === "validation" ? "narration" : detected) as keyof typeof indexes;
      const payloads = responses[channel] ?? (channel === "interaction" ? [{ proposedEvents: [] }] : [{ foo: "unexpected request" }]);
      const payload = detected === "validation" ? { findings: [] } : payloads[Math.min(indexes[channel], payloads.length - 1)];
      indexes[channel] += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 100, completion_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }));
}

beforeEach(async () => {
  await resetDatabase();
  setActivePinia(createPinia());
  resetAiSessionStateForTests();
  world = buildGrayHarborWorld();
  runtime = await startTemplateWorld(world);
  timelineId = runtime.timelineId;
  await aiConfigsRepository.put(baseConfig());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("双通道叙事（Store 接线）", () => {
  it("旁白与对白独立生成；favorDelta 由对白通道落地；eventTypes 随条目持久化", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const player = gameRuntime.getPlayer()!;
    const npc = createNpcCharacter(world, timelineId, {
      name: "老盐",
      locationId: player.locationId,
      personality: "说话短，爱用潮水打比方",
    });
    await gameRuntime.spawnCharacter(npc);

    stubChannelResponses({
      dialogue: [{
        lines: [{ characterId: npc.id, text: "今天潮水不错。", emotion: "平静" }],
        favorDelta: [{ characterId: npc.id, delta: 3, reason: "搭话" }],
      }],
      narration: [{ narration: NARRATION, proposedEvents: [] }],
    });

    const result = await game.submitAction("talk", { topic: "海雾" }, [npc.id]);
    expect(result.ok).toBe(true);

    const entry = game.entries[game.entries.length - 1];
    expect(entry.narration).toBe(NARRATION);
    expect(entry.dialogue).toEqual([{ characterId: npc.id, text: "今天潮水不错。", emotion: "平静" }]);
    expect(entry.eventTypes).toContain("CHARACTER_TALKED");

    // 对白通道的 favorDelta 已落地（方向 = NPC 对玩家）
    expect(favorabilityOf(gameRuntime.getState(), npc.id, player.id)).toBe(3);

    // 持久化后可恢复 eventTypes（旧字段可选，这里断言新条目）
    const persisted = (await narrativeHistoryRepository.byTimeline(timelineId)).find((item) => item.id === entry.id);
    expect(persisted?.eventTypes).toContain("CHARACTER_TALKED");
  });

  it("对白通道失败：旁白保留、对白本地兜底并提示一次 warning", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const player = gameRuntime.getPlayer()!;
    const npc = createNpcCharacter(world, timelineId, { name: "老盐", locationId: player.locationId });
    await gameRuntime.spawnCharacter(npc);

    stubChannelResponses({
      dialogue: [{ foo: "bar" }, { foo: "bar" }],
      narration: [{ narration: NARRATION, proposedEvents: [] }],
    });

    const result = await game.submitAction("talk", { topic: "海雾" }, [npc.id]);
    expect(result.ok).toBe(true);

    const entry = game.entries[game.entries.length - 1];
    expect(entry.narration).toBe(NARRATION);
    // 本地兜底至少让在场 NPC 说一句话
    expect(entry.dialogue.length).toBeGreaterThan(0);
    expect(entry.dialogue[0].characterId).toBe(npc.id);
    expect(useToast().toast.value?.kind).toBe("warning");
    expect(useToast().toast.value?.message).toContain("本地对白");
  });

  it("后续角色耗尽步骤额度时保留已完成的对白、规划依据与好感度", async () => {
    await aiConfigsRepository.put({ ...baseConfig(), agentConfig: { maxStepsPerAgent: 1 } });
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const player = gameRuntime.getPlayer()!;
    await gameRuntime.spawnCharacter(createNpcCharacter(world, timelineId, { name: "老盐", locationId: player.locationId }));
    await gameRuntime.spawnCharacter(createNpcCharacter(world, timelineId, { name: "小潮", locationId: player.locationId }));
    const [first, second] = [...gameRuntime.getState().characters.values()].filter(character => character.kind === "npc" && character.alive && character.locationId === player.locationId);
    gameRuntime.getState().world.narrativeConfig.dialogueRatio = 1;
    const line = { characterId: first.id, text: "海雾快散了，咱们这就走。", emotion: "平静" };
    let plannerDialogue: unknown;
    let secondAskedForTool = false;
    vi.stubGlobal("fetch", vi.fn(async (_url: unknown, init?: RequestInit) => {
      const messages = JSON.parse(String(init?.body)).messages;
      const channel = channelOf(messages);
      const input = JSON.parse(messages.find((message: { role: string }) => message.role === "user").content);
      if (channel === "dialogue") {
        if (input.data.voices[0].id === first.id) return response({ lines: [line], favorDelta: [{ characterId: first.id, delta: 3, reason: "约定同行" }] });
        expect(input.data.voices[0].id).toBe(second.id);
        secondAskedForTool = true;
        return response({ toolCalls: [{ id: "query", name: "read_world", arguments: { section: "rules" } }] });
      }
      if (channel === "interaction") {
        plannerDialogue = input.data.dialogue;
        return response({ proposedEvents: [] });
      }
      return response(channel === "validation" ? { findings: [] } : { narration: NARRATION, proposedEvents: [] });
    }));

    expect((await game.submitAction("attempt", { intent: "问问大家现在能不能走。" })).ok).toBe(true);
    const entry = game.entries.at(-1)!;
    expect(secondAskedForTool).toBe(true);
    expect(entry.dialogue).toEqual([line]);
    expect(plannerDialogue).toEqual([line]);
    expect(favorabilityOf(gameRuntime.getState(), first.id, player.id)).toBe(3);
    const persisted = (await narrativeHistoryRepository.byTimeline(timelineId)).find(item => item.id === entry.id);
    expect(persisted?.dialogue).toEqual([line]);
  });

  it("世界启用 NPC 自主行动后自动落地微小行为并将重大事件留给玩家确认", async () => {
    const configuredWorld: WorldDefinition = {
      ...world,
      narrativeConfig: {
        ...world.narrativeConfig,
        npcAgency: { enabled: true, maxNpcActorsPerTurn: 1 },
      },
    };
    await worldsRepository.put(configuredWorld);

    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const player = gameRuntime.getPlayer()!;
    const npc = createNpcCharacter(configuredWorld, timelineId, { name: "老盐", locationId: player.locationId });
    await gameRuntime.spawnCharacter(npc);
    const questId = world.quests[0].id;
    const majorProposal = {
      type: "QUEST_COMPLETED",
      actorId: npc.id,
      targetIds: [],
      payload: { questId },
      reason: "老盐声称任务已经完成",
      importance: "S" as const,
    };
    const checkedMajor = validateProposals({ narration: "", proposedEvents: [majorProposal] }, gameRuntime.getState());
    expect(checkedMajor.decisions).toHaveLength(1);
    expect(checkedMajor.decisions[0].decision.allowed).toBe(true);

    stubChannelResponses({
      npcAgency: [{
        narration: "老盐先和旅者打了招呼。",
        proposedEvents: [
          {
            type: "CHARACTER_TALKED",
            actorId: npc.id,
            targetIds: [player.id],
            payload: { characterId: npc.id, topic: "潮汐", message: "晚潮要来了。" },
            reason: "回应旅者",
            importance: 0.2,
          },
          {
            type: "QUEST_COMPLETED",
            actorId: npc.id,
            targetIds: [],
            payload: { questId },
            reason: "老盐声称任务已经完成",
            importance: 0.9,
          },
        ],
      }],
      narration: [{ narration: NARRATION, proposedEvents: [] }],
      dialogue: [{ lines: [] }],
    });

    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
    const persistedEvents = await eventsRepository.byTimeline(timelineId);
    const pendingProposals = await aiProposalsRepository.pendingByTimeline(timelineId);
    expect(persistedEvents.some((event) => event.type === "CHARACTER_TALKED" && event.actorId === npc.id)).toBe(true);
    expect(game.entries.at(-1)?.eventTypes).toContain("CHARACTER_TALKED");
    const pendingQuest = pendingProposals.find((proposal) =>
      proposal.batchActionId.startsWith("ai-prop-") && proposal.event.type === "QUEST_COMPLETED",
    );
    expect(pendingQuest).toBeDefined();
    expect(game.proposals.some((proposal) => proposal.id === pendingQuest?.id)).toBe(true);
    expect(gameRuntime.getState().quests.get(questId)?.status).not.toBe("completed");
  });

  it.each([
    ["硬性旁白问题", [{ severity: "hard", detail: "空转叙述" }], { ok: true, conflicts: [] }],
    ["权威事实冲突", [], { ok: false, conflicts: [{ kind: "character_dead", detail: "角色已经死亡", action: "reject" }] }],
  ])("%s 后不落地 AI 提议", async (_name, narrationIssues, conflicts) => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const player = gameRuntime.getPlayer()!;
    const currencyId = world.currencies[0].id;
    const before = player.currencies[currencyId] ?? 0;
    const event = {
      type: "GOLD_CHANGED",
      actorId: player.id,
      targetIds: [],
      payload: { currencyId, delta: 25, reason: "拒绝的剧情奖励" },
      reason: "拒绝的剧情奖励",
      importance: "B",
    };
    const proposed = {
      response: { narration: NARRATION, dialogue: [], proposedEvents: [] },
      proposedEvents: [event],
      decisions: [{ event, decision: { tier: "auto", allowed: true, reason: "合法" }, index: 0 }],
      rejected: [],
    };
    vi.spyOn(aiService, "generate").mockResolvedValue({
      raw: "{}",
      response: { narration: NARRATION, dialogue: [], proposedEvents: [] },
      validated: proposed,
      conflicts,
      repetition: { overall: 0, findings: [], needsRetry: false },
      quality: undefined,
      qualityRetries: 0,
      degrade: { mode: "none", reason: "" },
      log: {} as never,
      context: {} as never,
      direction: { mode: "exploration", directive: "", reason: "" },
      narrativeMode: "split",
      dialogueFallback: false,
      dialogueRejected: [],
      narrationIssues,
      logs: [],
    } as never);

    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
    expect(gameRuntime.getPlayer()!.currencies[currencyId] ?? 0).toBe(before);
  });
});
