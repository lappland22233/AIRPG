import { beforeEach, describe, expect, it } from "vitest";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { MemoryService } from "@/modules/memory/memory-service";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { applyGodOperation } from "@/modules/god/god-director";
import { scoreMemory, DEFAULT_WEIGHTS } from "@/modules/memory/retrieval-engine";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, MemoryRecord, RetrievalQuery } from "@/types";

const promise = (id: string, promiseId: string, type: "PROMISE_MADE" | "PROMISE_FULFILLED", occurredAt: number): GameEvent => ({
  id, timelineId: "w:main", turnId: id, seq: occurredAt, type, actorId: "player", targetIds: [],
  payload: { npcId: "npc", promiseId, description: promiseId }, occurredAt, sourceActionId: id, rulesetVersion: 1, importance: "S",
});
// currentSeq 必须 ≥ 已提交事件的 seq（10/20/30）：检索现在会排除 sourceSeq > currentSeq 的未来记忆（B6）
const query: RetrievalQuery = { worldId: "w", timelineId: "w:main", entityIds: ["npc"], keywords: [], questIds: [], locationIds: [], currentSeq: 40, currentWorldTime: 40, topK: 20 };

describe("记忆事实版本", () => {
  beforeEach(async () => { await resetDatabase(); });

  it("不同承诺不会互相取代，同一承诺的兑现会持久化取代且重载一致", async () => {
    const service = new MemoryService();
    await service.load("w", "w:main");
    await service.onEventsCommitted("w", "w:main", [promise("e1", "p1", "PROMISE_MADE", 10)]);
    await service.onEventsCommitted("w", "w:main", [promise("e2", "p2", "PROMISE_MADE", 20)]);
    expect(service.search(query).hits.filter(h => h.memory.category === "promise")).toHaveLength(2);
    await service.onEventsCommitted("w", "w:main", [promise("e3", "p1", "PROMISE_FULFILLED", 30)]);
    const stored = (await memoriesRepository.byTimeline("w:main")).filter(m => m.category === "promise");
    expect(stored.find(m => m.sourceEventIds.includes("e1"))).toMatchObject({ status: "superseded", validUntil: 30 });
    expect(stored.find(m => m.sourceEventIds.includes("e2"))?.status).toBe("active");
    const before = service.search(query).hits.filter(h => h.memory.category === "promise").map(h => h.memory.id).sort();
    await service.load("w", "w:main");
    expect(service.search(query).hits.filter(h => h.memory.category === "promise").map(h => h.memory.id).sort()).toEqual(before);
    expect(before).toHaveLength(2);
  });

  it("新近度与过期时间使用世界分钟而非事件序号", () => {
    const record: MemoryRecord = { id: "m", worldId: "w", timelineId: "w:main", category: "story", subjectIds: ["npc"], relatedEntityIds: [], content: "test", sourceEventIds: [], confidence: 1, importance: 1, importanceLevel: "A", factKind: "certain", createdAt: 0, validFrom: 60, validUntil: 100, status: "active", tags: [] };
    const service = new MemoryService();
    service.index.add(record);
    expect(service.search({ ...query, currentSeq: 9999, currentWorldTime: 99 }).hits).toHaveLength(1);
    expect(service.search({ ...query, currentSeq: 1, currentWorldTime: 100 }).hits).toHaveLength(0);
    const now = scoreMemory(record, { ...query, currentWorldTime: 60 }, new Map(), DEFAULT_WEIGHTS).recency;
    const later = scoreMemory(record, { ...query, currentWorldTime: 60 + 60 * 24 * 30 }, new Map(), DEFAULT_WEIGHTS).recency;
    expect(now).toBe(1);
    expect(later).toBe(0);
  });

  it("God 复活取代死亡状态记忆，重载后仍保留复活事实及死亡历史", async () => {
    const world = testWorld();
    world.godMode = { enabled: true, directives: "" };
    const runtime = await startTemplateWorld(world);
    const npc = [...runtime.getState().characters.values()].find((character) => character.kind === "npc")!;
    const service = new MemoryService();
    await service.load(world.id, runtime.timelineId);
    runtime.onAfterCommit(async (events) => { await service.onEventsCommitted(world.id, runtime.timelineId, events); });

    await applyGodOperation(runtime, { kind: "set_health", characterId: npc.id, value: 0 });
    await applyGodOperation(runtime, { kind: "set_health", characterId: npc.id, value: 1 });
    const versions = (await memoriesRepository.byTimeline(runtime.timelineId)).filter((memory) => memory.category === "death" && memory.subjectIds.includes(npc.id));
    expect(versions).toHaveLength(2);
    const death = versions.find((memory) => memory.tags.includes("死亡"))!;
    const revival = versions.find((memory) => memory.tags.includes("复活"))!;
    expect(death).toMatchObject({ status: "superseded", supersededBy: revival.id });
    expect(revival).toMatchObject({ status: "active", factKind: "certain", importanceLevel: "S" });

    await service.load(world.id, runtime.timelineId);
    // currentSeq 放大：确保不按序列过滤掉 God 操作产生的记忆（真实运行时为 lastEventSeq）
    const result = service.search({ ...query, currentSeq: 9999, worldId: world.id, timelineId: runtime.timelineId, entityIds: [npc.id] });
    expect(result.hits.filter((hit) => hit.memory.category === "death").map((hit) => hit.memory.id)).toEqual([revival.id]);
    expect((await GameRuntime.load(world.id, runtime.timelineId))?.getState().characters.get(npc.id)?.alive).toBe(true);
  });
});
