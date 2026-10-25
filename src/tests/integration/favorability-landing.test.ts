/**
 * favorDelta 落地 + NPC 主动打招呼注入（集成测试）。
 *
 * 1. AI favorDelta → sanitizeFavorDelta 轻校验 → 转译 FAVORABILITY_CHANGED →
 *    submitProposals（幂等键 `fav-${turnId}`）落地 → `npc.relationships[playerId].favorability` 变化；
 * 2. load() 重建一致性：落地后 GameRuntime.load() 重放事件日志，favorability 与落地时刻一致；
 * 3. 重复落地幂等：重试叙事后同 turnId 再落地是 duplicate no-op（好感度不叠加）；
 * 4. 失败隔离（硬约束）：落地失败只 warning toast，玩家回合与叙事条目绝不回滚；
 * 5. 打招呼注入：PLAYER_MOVED 后 buildGreetings 并进 entry.dialogue 最前面（AI 对白之前）。
 *
 * ⚠️ 用例 1~3 依赖 `src/modules/engine/game-state.ts` 的 FAVORABILITY_CHANGED 归约器
 * （另一 agent 并行添加）；归约器未落地时这三条会失败，属于预期等待项。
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
import { buildGreetings } from "@/modules/relations/greetings";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { AiConfig, ProposedEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let timelineId: string;

/** 造一个最小可用 AI 配置（worldId 绑定保证 listForWorld 命中，触发 AI 叙事路径） */
function baseConfig(): AiConfig {
  return {
    id: "cfg-favor-test",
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
      id: "p1", providerId: "openai-compatible", modelName: "gpt-test",
      supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD",
    },
    cacheConfig: { supportsCaching: "unknown" },
    // 本文件覆盖 favorDelta 落地与打招呼注入（与生成方式无关），用单次模式保持既有断言口径
    narrativeMode: "combined",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

/** Mock AI 输出（OpenAI 兼容响应） */
function stubStory(story: unknown): void {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify(story) } }],
    usage: { prompt_tokens: 300, completion_tokens: 80 },
  }), { status: 200, headers: { "Content-Type": "application/json" } })));
}

/** FAVORABILITY_CHANGED 提议事件（方向契约：subjectId = NPC，targetId = 玩家） */
function favorEvent(npcId: string, delta: number, reason = "测试好感度落地"): ProposedEvent {
  return {
    type: "FAVORABILITY_CHANGED",
    actorId: npcId,
    targetIds: [playerId],
    payload: { subjectId: npcId, targetId: playerId, delta, reason },
    reason,
    importance: "A",
  };
}

beforeEach(async () => {
  await resetDatabase();
  setActivePinia(createPinia());
  world = buildGrayHarborWorld();
  runtime = await startTemplateWorld(world);
  playerId = runtime.getPlayer()!.id;
  timelineId = runtime.timelineId;
  await aiConfigsRepository.put(baseConfig());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("favorDelta 转译落地（集成）", () => {
  it("AI favorDelta → FAVORABILITY_CHANGED 落地 → 好感度变化；load() 重建后一致", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const npc = createNpcCharacter(world, timelineId, { name: "老盐", locationId: world.locations[0].id });
    await gameRuntime.spawnCharacter(npc);

    stubStory({
      narration: "老盐把腌好的鱼搬上码头，冲你点了点头。",
      dialogue: [{ characterId: npc.id, text: "今天潮水不错。", emotion: "平静" }],
      proposedEvents: [],
      favorDelta: [{ characterId: npc.id, delta: 5, reason: "守信" }],
    });

    const played = await game.submitAction("rest", { hours: 1 });
    expect(played.ok).toBe(true);

    // 落地：npc.relationships[playerId].favorability 变化（方向 = NPC 对玩家的好感）
    expect(favorabilityOf(gameRuntime.getState(), npc.id, playerId)).toBe(5);

    // load() 重建：事件日志重放后 favorability 一致
    const reloaded = await GameRuntime.load(world.id, timelineId);
    expect(reloaded).not.toBeNull();
    expect(favorabilityOf(reloaded!.getState(), npc.id, playerId)).toBe(5);
  });

  it("重复落地幂等：重试叙事后同 turnId 再落地是 no-op（好感度不叠加）", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const npc = createNpcCharacter(world, timelineId, { name: "老盐", locationId: world.locations[0].id });
    await gameRuntime.spawnCharacter(npc);

    stubStory({
      narration: "老盐冲你点了点头。",
      proposedEvents: [],
      favorDelta: [{ characterId: npc.id, delta: 5, reason: "守信" }],
    });

    const played = await game.submitAction("rest", { hours: 1 });
    expect(played.ok).toBe(true);
    expect(favorabilityOf(gameRuntime.getState(), npc.id, playerId)).toBe(5);

    // 重试叙事：同 turnId 再次走 favorDelta 落地 → `fav-${turnId}` duplicate no-op，不叠加为 10
    await game.retryNarration();
    expect(favorabilityOf(gameRuntime.getState(), npc.id, playerId)).toBe(5);

    // 显式按同一幂等键重复提交 → duplicate no-op
    const turnId = game.entries[game.entries.length - 1].turnId;
    const again = await gameRuntime.submitProposals({
      actionId: `fav-${turnId}`,
      turnId,
      events: [favorEvent(npc.id, 5, "重复提交")],
    });
    expect(again.duplicate).toBe(true);
    expect(favorabilityOf(gameRuntime.getState(), npc.id, playerId)).toBe(5);
  });

  it("失败隔离：落地失败只 warning toast，玩家回合与叙事条目绝不回滚", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const npc = createNpcCharacter(world, timelineId, { name: "老盐", locationId: world.locations[0].id });
    await gameRuntime.spawnCharacter(npc);

    // 强制落地失败（无论归约器是否就绪）：模拟 schema / 归约抛错
    vi.spyOn(gameRuntime, "submitProposals").mockRejectedValue(new Error("归约失败"));

    stubStory({
      narration: "老盐把腌好的鱼搬上码头。",
      proposedEvents: [],
      favorDelta: [{ characterId: npc.id, delta: 5, reason: "守信" }],
    });

    const turnCountBefore = gameRuntime.getState().turnCount;
    const entriesBefore = (await narrativeHistoryRepository.byTimeline(timelineId)).length;
    const played = await game.submitAction("rest", { hours: 1 });
    expect(played.ok).toBe(true);

    // 玩家回合照常推进（绝不回滚）
    expect(gameRuntime.getState().turnCount).toBe(turnCountBefore + 1);
    // 叙事条目已持久化（绝不回滚）
    const entries = await narrativeHistoryRepository.byTimeline(timelineId);
    expect(entries.length).toBe(entriesBefore + 1);
    expect(entries[entries.length - 1].narration).toContain("老盐");
    // 好感度未变（只丢好感度批次）
    expect(favorabilityOf(gameRuntime.getState(), npc.id, playerId)).toBe(0);
    // 降级为 warning toast
    expect(useToast().toast.value?.kind).toBe("warning");
    expect(useToast().toast.value?.message).toBe("好感度落地失败，已忽略");
  });
});

describe("NPC 主动打招呼注入（集成）", () => {
  it("PLAYER_MOVED 后招呼并进 entry.dialogue 最前面（AI 对白之前）", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const target = world.locations[1];
    const npc = createNpcCharacter(world, timelineId, { name: "账房先生·霍恩", locationId: target.id });
    await gameRuntime.spawnCharacter(npc);

    stubStory({
      narration: "你走进账房，霍恩从账本后抬起头。",
      dialogue: [{ characterId: npc.id, text: "你来啦。", emotion: "平静" }],
      proposedEvents: [],
    });

    const played = await game.submitAction("move", { toLocationId: target.id });
    expect(played.ok).toBe(true);

    const entry = game.entries[game.entries.length - 1];
    // 招呼与确定性 buildGreetings 输出一致（同一天同一 NPC 台词稳定）
    const greetings = buildGreetings(gameRuntime.getState(), target.id, 3);
    expect(greetings.length).toBeGreaterThan(0);
    expect(entry.dialogue.slice(0, greetings.length)).toEqual(greetings);
    // AI 对白在招呼之后
    expect(entry.dialogue[entry.dialogue.length - 1]).toEqual({ characterId: npc.id, text: "你来啦。", emotion: "平静" });

    // 幂等：刷新后由 narrativeHistoryRepository.byTimeline 恢复，不会重复注入
    const restored = (await narrativeHistoryRepository.byTimeline(timelineId)).find((e) => e.id === entry.id);
    expect(restored!.dialogue).toEqual(entry.dialogue);
  });
});
