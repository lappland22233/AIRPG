/**
 * 阶段四回归（A4）：回档时叙事条目按被回档回合的 turnId 集合精确删除。
 * 场景：无事件回合的旁白条目 seq 复用了上一个事件的 seq（≤ targetSeq），
 * 旧逻辑只按 seq > targetSeq 删除会残留该旁白；新逻辑按 turnId 命中删除。
 */

import { describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { rollbackTimeline } from "@/modules/save/timeline-manager";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import type { NarrativeEntry } from "@/types";

describe("回档：叙事清理按 turnId 精确删除", () => {
  it("无事件回合的旁白不残留，保留回合的旁白不受影响", async () => {
    await resetDatabase();
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, {
      name: "旅行者",
      startLocationId: world.locations[0].id,
    });
    const playerId = runtime.getPlayer()!.id;
    const worldId = world.id;
    const timelineId = runtime.timelineId;

    // 回合 1：产生事件的正常回合
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    const targetSeq = runtime.getState().lastEventSeq;

    // 回合 2：将被回档的回合（产生事件）
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    const { eventsRepository } = await import("@/db/repositories/events-repository");
    const allEvents = await eventsRepository.byTimeline(timelineId);
    const keptTurnId = allEvents.filter((e) => e.seq <= targetSeq).at(-1)?.turnId ?? "turn-kept";
    const removedTurnId = allEvents.filter((e) => e.seq > targetSeq).at(-1)?.turnId ?? "turn-removed";
    expect(removedTurnId).not.toBe(keptTurnId);

    // 叙事条目：
    // - kept：属于保留回合（seq ≤ target）
    // - stale：属于被回档回合但 seq 复用 targetSeq（旧逻辑会残留）
    // - stale2：属于被回档回合且 seq > target（两种逻辑都应删除）
    const entry = (id: string, turnId: string, seq: number, narration: string): NarrativeEntry => ({
      id, worldId, timelineId, turnId, seq, narration,
      dialogue: [], eventIds: [], createdAt: Date.now(),
    });
    await narrativeHistoryRepository.put(entry("n-kept", String(keptTurnId), targetSeq, "kept-narration"));
    await narrativeHistoryRepository.put(entry("n-stale", String(removedTurnId), targetSeq, "stale-narration-reused-seq"));
    await narrativeHistoryRepository.put(entry("n-stale2", String(removedTurnId), targetSeq + 1, "stale-narration-high-seq"));

    const result = await rollbackTimeline(worldId, timelineId, targetSeq);
    expect(result.removedEvents).toBeGreaterThan(0);

    const remaining = await narrativeHistoryRepository.byTimeline(timelineId);
    const remainingIds = remaining.map((e) => e.id);
    expect(remainingIds).toContain("n-kept");
    expect(remainingIds).not.toContain("n-stale");
    expect(remainingIds).not.toContain("n-stale2");
  });
});
