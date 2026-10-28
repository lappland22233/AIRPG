import { beforeEach, describe, expect, it } from "vitest";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { MemoryService } from "@/modules/memory/memory-service";
import { scoreMemory, DEFAULT_WEIGHTS } from "@/modules/memory/retrieval-engine";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, MemoryRecord, RetrievalQuery } from "@/types";

const promise = (id: string, promiseId: string, type: "PROMISE_MADE" | "PROMISE_FULFILLED", occurredAt: number): GameEvent => ({
  id, timelineId: "w:main", turnId: id, seq: occurredAt, type, actorId: "player", targetIds: [],
  payload: { npcId: "npc", promiseId, description: promiseId }, occurredAt, sourceActionId: id, rulesetVersion: 1, importance: "S",
});
const query: RetrievalQuery = { worldId: "w", timelineId: "w:main", entityIds: ["npc"], keywords: [], questIds: [], locationIds: [], currentSeq: 4, currentWorldTime: 40, topK: 20 };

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
});
