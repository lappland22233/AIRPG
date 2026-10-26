import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { aiService } from "@/modules/ai/ai-service";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { memoryService } from "@/modules/memory/memory-service";
import { buildPrompt } from "@/modules/ai/prompt-builder";
import { estimateTokens } from "@/modules/ai/context-builder";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { agentConfig, channelOf, response } from "@/tests/helpers/agent-test-utils";
import type { GameAction } from "@/types";
const TEXT = "旅者把门推开，鞋底碾过碎石。绳子挂在窗钩上，木板的一端翘了起来。铁扣撞上门框，门外的脚步停在台阶下。";
beforeEach(async () => { await resetDatabase(); memoryService.index.clear(); });
afterEach(() => vi.unstubAllGlobals());
describe("Agent scenario request and context benchmarks (mock provider, no real cache claims)", () => {
  it.each(["simple", "history", "instances", "world-change"] as const)("%s", async scenario => {
    const world = testWorld(); await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, { name: "旅者", startLocationId: world.locations[0].id });
    const state = runtime.getState(); const config = agentConfig();
    const action: GameAction = { id: "bench", turnId: "bench", type: scenario === "simple" || scenario === "history" ? "rest" : "inspect",
      actorId: runtime.getPlayer()!.id, targetIds: [], parameters: {}, source: "player", rulesetVersion: 1, createdAt: 1 };
    const counted: Array<{ channel: string; tokens: number }> = [];
    const stages = new Map<string, number>();
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)); const channel = channelOf(body.messages);
      counted.push({ channel, tokens: estimateTokens(JSON.stringify({ messages: body.messages, tools: body.tools })) });
      const step = stages.get(channel) ?? 0; stages.set(channel, step + 1);
      if ((scenario === "history" && channel === "narration" || scenario === "instances" && channel === "interaction") && step === 0) {
        return response(null, [{ id: "lookup", type: "function", function: { name: scenario === "history" ? "search_memories" : "search_entities",
          arguments: scenario === "history" ? '{"query":"灯塔"}' : '{"kind":"instance"}' } }], {});
      }
      if (channel === "validation") return response({ findings: [] }, undefined, {});
      if (channel === "interaction") return response({ proposedEvents: scenario === "world-change" ? [
        { type: "ITEM_ADDED", payload: { itemId: "new-stone", name: "石子", description: "灰色石子" }, reason: "发现", importance: 0.4 },
        { type: "ITEM_ACQUIRED", actorId: action.actorId, payload: { itemId: "new-stone", quantity: 1 }, reason: "拾起", importance: 0.4 },
      ] : [] }, undefined, {});
      return response({ narration: TEXT, proposedEvents: [], continuityNotes: scenario === "history" ? [{ subjectIds: [], claim: "历史需查证" }] : [] }, undefined, {});
    }));
    const baseline = buildPrompt(state, action, config);
    const started = performance.now();
    const result = await aiService.generate({ state, config, action, retryPolicy: { maxRetries: 0, acceptThreshold: 0 },
      prepareProposals: events => runtime.prepareProposals({ actionId: "ai-prop-bench", turnId: "bench", events }),
      discardPreparedProposals: id => runtime.discardPreparedProposals(id) });
    const report = { scenario, requests: counted.length, estimatedInputTokens: counted.reduce((n, row) => n + row.tokens, 0),
      largestRequestTokens: Math.max(...counted.map(row => row.tokens)), legacyStaticPromptTokens: baseline.messages.reduce((n, m) => n + estimateTokens(m.content), 0),
      mockLocalDurationMs: Math.round(performance.now() - started) };
    console.log(`[agent-bench] ${JSON.stringify(report)}`);
    expect(counted.length).toBe(scenario === "simple" ? 1 : 3);
    expect(result.logs).toHaveLength(counted.length);
    expect(result.logs.every(log => log.usage.promptTokens === undefined)).toBe(true);
    expect(result.unresolvedWorldConflict).toBe(false);
    if (scenario === "world-change") {
      expect(result.validated.proposedEvents).toHaveLength(2);
      expect(result.preparedId).toBeDefined();
      expect(runtime.getState().dynamicItems).toHaveLength(0);
      runtime.discardPreparedProposals(result.preparedId!);
    }
  });
});
