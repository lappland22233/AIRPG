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
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { favorabilityOf } from "@/modules/relations/favorability";
import { resetAiSessionStateForTests } from "@/modules/ai/ai-service";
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

function stubChannelResponses(responses: Partial<Record<"dialogue" | "interaction" | "narration", unknown[]>>): void {
  const indexes: Record<"dialogue" | "interaction" | "narration", number> = { dialogue: 0, interaction: 0, narration: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const system = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      const channel = system.includes("镜头叙述者") ? "narration" : system.includes("交谈行动规划 agent") ? "interaction" : "dialogue";
      const payloads = responses[channel] ?? [{ foo: "unexpected request" }];
      const payload = payloads[Math.min(indexes[channel], payloads.length - 1)];
      indexes[channel] += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify(payload) } }],
          usage: { prompt_tokens: 100, completion_tokens: 30 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }),
  );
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
});
