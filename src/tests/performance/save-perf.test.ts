/**
 * 阶段 6 性能验收：5000 回合合成历史下的检索 P95 与状态提交 P95。
 * 阈值宽松以避免 CI 抖动；实测值打印到控制台并记入 docs/testing.md。
 * 说明：合成历史仅用于记忆检索压力；状态提交在真实运行时上测量（fake-indexeddb 内存库）。
 */

import { describe, expect, it } from "vitest";
import { generateSyntheticHistory } from "@/tests/fixtures/synthetic-history";
import { MemoryIndex } from "@/modules/memory/memory-index";
import { extractMemoriesFromEvents, newMemoryId } from "@/modules/memory/memory-extractors";
import { retrieve } from "@/modules/memory/retrieval-engine";
import type { MemoryRecord } from "@/types";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

describe("性能验收：长历史检索与状态提交", () => {
  it("5000 回合合成历史下检索 P95 < 200ms", () => {
    const { events } = generateSyntheticHistory({ worldId: "w", turns: 5000 });
    const inputs = extractMemoriesFromEvents(events);
    const index = new MemoryIndex();
    for (const input of inputs) {
      const record: MemoryRecord = {
        ...input,
        id: newMemoryId(),
        worldId: "w",
        timelineId: "main",
        relatedEntityIds: input.relatedEntityIds ?? [],
        confidence: input.confidence ?? 1,
        factKind: input.factKind ?? "certain",
        createdAt: Date.now(),
        status: "active",
        tags: input.tags ?? [],
      };
      index.add(record);
    }

    const durations: number[] = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const result = retrieve(index, {
        worldId: "w",
        timelineId: "main",
        entityIds: ["npc-key-1"],
        keywords: ["承诺", "死亡", "灯塔"],
        questIds: ["quest-main"],
        locationIds: [],
        currentSeq: events.length,
        topK: 12,
      });
      durations.push(performance.now() - start);
      expect(result.hits.length).toBeLessThanOrEqual(12);
    }
    durations.sort((a, b) => a - b);
    const p95 = percentile(durations, 0.95);
    console.info(`[perf] 5000 回合检索：记忆数=${index.size} P50=${percentile(durations, 0.5).toFixed(2)}ms P95=${p95.toFixed(2)}ms`);
    expect(p95).toBeLessThan(200);
  });

  it("状态提交 P95 < 100ms（真实运行时，fake-indexeddb）", async () => {
    await resetDatabase();
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, { name: "旅行者", startLocationId: world.locations[0].id, startingGold: 50 });
    const playerId = runtime.getPlayer()!.id;

    const durations: number[] = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
      durations.push(performance.now() - start);
    }
    durations.sort((a, b) => a - b);
    const p95 = percentile(durations, 0.95);
    console.info(`[perf] 状态提交：P50=${percentile(durations, 0.5).toFixed(2)}ms P95=${p95.toFixed(2)}ms（30 回合）`);
    expect(p95).toBeLessThan(100);
  });
});
