import { afterEach, describe, expect, it, vi } from "vitest";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { manageMemoriesWithAi } from "@/modules/memory/ai-memory-manager";
import { extractMemoriesFromEvent } from "@/modules/memory/memory-extractors";
import { rollbackTimeline } from "@/modules/save/timeline-manager";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { AiConfig } from "@/types";

const config: AiConfig = {
  id: "memory-test", providerName: "openai-compatible", apiBaseUrl: "https://api.example.com/v1", apiKeyStorage: "memory",
  modelName: "mock", requestTimeoutMs: 5000, maxOutputTokens: 2000, temperature: 0.2, topP: 0.95,
  streaming: false, jsonMode: true, customHeaders: {}, extraParams: {},
  modelProfile: { id: "p", providerId: "openai-compatible", modelName: "mock", supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: false, currency: "USD" },
  cacheConfig: { supportsCaching: "unknown" }, createdAt: 1, updatedAt: 1,
};

afterEach(() => vi.unstubAllGlobals());

describe("修复重复意图的记忆来源", () => {
  it("回档到第一条意图后，保留其修复后的记忆并移除未来事件", async () => {
    await resetDatabase();
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, { name: "旅行者", startLocationId: world.locations[0].id });
    const playerId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "attempt", actorId: playerId, parameters: { intent: "查看大门" } });
    const cutoff = runtime.getState().lastEventSeq;
    await runtime.submit({ type: "attempt", actorId: playerId, parameters: { intent: "查看大门" } });
    const events = await eventsRepository.byTimeline(runtime.timelineId);
    const intents = events.filter(event => event.type === "PLAYER_INTENT_DECLARED").sort((a, b) => a.seq - b.seq);
    expect(intents).toHaveLength(2);
    const record = extractMemoriesFromEvent(intents[0])[0];
    await memoriesRepository.put({ ...record, id: "old-memory", worldId: world.id, timelineId: runtime.timelineId,
      relatedEntityIds: record.relatedEntityIds ?? [], factKind: record.factKind ?? "certain", tags: record.tags ?? [],
      sourceEventIds: [], createdAt: 1, status: "active", confidence: 1 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ memories: [{ id: "old-memory", sourceEventIds: [intents[1].id, intents[0].id] }] }) } }] }), { status: 200 })));
    await manageMemoriesWithAi({ worldId: world.id, timelineId: runtime.timelineId, config, events });
    expect((await memoriesRepository.get("old-memory"))?.sourceEventIds).toEqual([intents[0].id]);

    await rollbackTimeline(world.id, runtime.timelineId, cutoff);
    expect((await memoriesRepository.get("old-memory"))?.sourceEventIds).toEqual([intents[0].id]);
    expect(await eventsRepository.get(intents[1].id)).toBeUndefined();
  });
});
