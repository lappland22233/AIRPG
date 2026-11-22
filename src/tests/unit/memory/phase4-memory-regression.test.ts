/**
 * 阶段四回归：倒排索引区分度、currentSeq 过滤、story 版本化、跨世界隔离、摘要空输入、承诺偏移。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvertedIndex } from "@/modules/memory/inverted-index";
import { MemoryService } from "@/modules/memory/memory-service";
import { summarizeEvents } from "@/modules/memory/summarizer";
import { checkConflicts } from "@/modules/memory/conflict-checker";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { createEmptyState, type GameState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { AIStoryResponse, GameEvent, MemoryRecord, RetrievalQuery } from "@/types";

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "m1",
    worldId: "w1",
    timelineId: "w1:main",
    category: "story",
    subjectIds: [],
    relatedEntityIds: [],
    content: "测试内容",
    sourceEventIds: [],
    confidence: 1,
    importance: 0.7,
    importanceLevel: "A",
    factKind: "certain",
    createdAt: Date.now(),
    validFrom: 0,
    status: "active",
    tags: [],
    ...overrides,
  } as MemoryRecord;
}

function storyEvent(id: string, seq: number, type: string, actorId: string): GameEvent {
  return {
    id, timelineId: "w1:main", turnId: id, seq, type, actorId, targetIds: [],
    payload: { itemId: "it1", quantity: 1 }, occurredAt: seq * 10,
    sourceActionId: id, rulesetVersion: 1, importance: "A",
  } as GameEvent;
}

describe("异步记忆写入", () => {
  beforeEach(async () => { await resetDatabase(); });

  it("生产事件抽取拒绝已被删除的来源，保留当前合法事件写入", async () => {
    const service = new MemoryService();
    const event = storyEvent("committed", 1, "ITEM_ACQUIRED", "player");
    const removed = storyEvent("removed", 2, "ITEM_ACQUIRED", "player");
    await eventsRepository.put(event);
    expect((await service.onEventsCommitted("w1", "w1:main", [removed], undefined, true)).created).toEqual([]);
    expect(await memoriesRepository.byTimeline("w1:main")).toEqual([]);
    expect((await service.onEventsCommitted("w1", "w1:main", [event], undefined, true)).created.length).toBeGreaterThan(0);
  });

  it("陈旧索引写访问时间时不复活已删除的记录或覆盖当前的生命周期", async () => {
    const service = new MemoryService();
    const removed = makeRecord({ id: "removed", content: "码头描述" });
    const retained = makeRecord({ id: "retained", content: "码头描述" });
    await memoriesRepository.putMany([removed, retained]);
    await service.load("w1", "w1:main");
    await memoriesRepository.delete(removed.id);
    await memoriesRepository.put({ ...retained, status: "superseded", supersededBy: "new-id", tags: ["new-tag"] });
    service.search({ worldId: "w1", timelineId: "w1:main", entityIds: [], keywords: ["码头"], questIds: [], locationIds: [], currentSeq: 0, topK: 5 });

    await vi.waitFor(async () => expect((await memoriesRepository.get(retained.id))?.lastAccessedAt).toBeGreaterThan(0));
    expect(await memoriesRepository.get(removed.id)).toBeUndefined();
    expect(await memoriesRepository.get(retained.id)).toMatchObject({ status: "superseded", supersededBy: "new-id", tags: ["new-tag"] });
  });
});

describe("倒排索引：IDF 区分度与精确删除（B5）", () => {
  it("稀有词得分高于全库通用 bigram（中文检索区分度）", () => {
    const index = new InvertedIndex();
    // doc1 含稀有词「星陨」；所有文档都含通用词「码头」
    index.add("d1", "星陨之剑藏在码头仓库");
    index.add("d2", "码头的钟声在清晨敲响");
    index.add("d3", "渔船停靠在码头边");
    index.add("d4", "商人在码头卸货");
    index.add("d5", "码头尽头有一座灯塔");
    const rare = index.query("星陨");
    const common = index.query("码头");
    expect(rare.get("d1")).toBeGreaterThan(0);
    // 通用词命中全部文档（df=N → IDF 低），稀有词只命中一个（IDF 高）
    expect(rare.get("d1")!).toBeGreaterThan(common.get("d1")!);
    expect(common.size).toBe(5);
    expect(rare.size).toBe(1);
  });

  it("query 重复 token 不重复计分", () => {
    const index = new InvertedIndex();
    index.add("d1", "码头的钟声在清晨敲响");
    const once = index.query("码头");
    const twice = index.query("码头码头码头");
    expect(twice.get("d1")).toBeCloseTo(once.get("d1")!, 10);
  });

  it("停用词被过滤", () => {
    expect(InvertedIndex.tokenize("the lighthouse and the fog")).not.toContain("the");
    expect(InvertedIndex.tokenize("the lighthouse and the fog")).toContain("lighthouse");
    expect(InvertedIndex.tokenize("他们已经到了码头")).not.toContain("已经");
  });

  it("remove 精确删除：不影响其它文档共享的 token", () => {
    const index = new InvertedIndex();
    index.add("d1", "码头仓库");
    index.add("d2", "码头钟声");
    index.remove("d1");
    const hits = index.query("码头");
    expect(hits.has("d1")).toBe(false);
    expect(hits.get("d2")).toBeGreaterThan(0);
    expect(index.size).toBe(1);
  });

  it("bulkLoad 清空重建，与逐条 add 结果一致", () => {
    const a = new InvertedIndex();
    a.add("d1", "灯塔在雾中闪烁");
    a.add("d2", "货箱里有咸鱼");
    const b = new InvertedIndex();
    b.bulkLoad([
      { docId: "d1", text: "灯塔在雾中闪烁" },
      { docId: "d2", text: "货箱里有咸鱼" },
    ]);
    expect(b.size).toBe(2);
    expect(b.query("灯塔").get("d1")).toBeCloseTo(a.query("灯塔").get("d1")!, 10);
    // bulkLoad 会清掉旧数据
    b.bulkLoad([{ docId: "d3", text: "新的内容" }]);
    expect(b.size).toBe(1);
    expect(b.query("灯塔").size).toBe(0);
  });
});

describe("检索：currentSeq 过滤未来记忆（B6）", () => {
  it("sourceSeq 超过 currentSeq 的记忆被排除并给出原因", () => {
    const service = new MemoryService();
    service.index.add(makeRecord({ id: "past", content: "过去的码头往事", sourceSeq: 5 }));
    service.index.add(makeRecord({ id: "future", content: "未来的码头变故", sourceSeq: 50 }));
    const query: RetrievalQuery = {
      worldId: "w1", timelineId: "w1:main", entityIds: [], keywords: ["码头"],
      questIds: [], locationIds: [], currentSeq: 10, topK: 10,
    };
    const result = service.search(query);
    expect(result.hits.map((h) => h.memory.id)).toEqual(["past"]);
    expect(result.excluded.some((e) => e.memoryId === "future" && e.reason.includes("超过当前 seq"))).toBe(true);
    // currentSeq 足够大时未来记忆可见
    expect(service.search({ ...query, currentSeq: 100 }).hits.map((h) => h.memory.id).sort()).toEqual(["future", "past"]);
  });
});

describe("story 记忆版本化（B8/B9）", () => {
  beforeEach(async () => { await resetDatabase(); });

  it("同 (category, subjectIds, eventType) 的 story 后版本取代前版本", async () => {
    const service = new MemoryService();
    await service.load("w1", "w1:main");
    await service.onEventsCommitted("w1", "w1:main", [storyEvent("e1", 1, "ITEM_ACQUIRED", "player")]);
    await service.onEventsCommitted("w1", "w1:main", [storyEvent("e2", 2, "ITEM_ACQUIRED", "player")]);
    const stories = (await memoriesRepository.byTimeline("w1:main")).filter((m) => m.category === "story");
    expect(stories).toHaveLength(2);
    const old = stories.find((m) => m.sourceEventIds.includes("e1"))!;
    const fresh = stories.find((m) => m.sourceEventIds.includes("e2"))!;
    expect(old.status).toBe("superseded");
    expect(old.supersededBy).toBe(fresh.id);
    expect(fresh.status).toBe("active");
  });

  it("不同 eventType 或不同主体的 story 不互相取代", async () => {
    const service = new MemoryService();
    await service.load("w1", "w1:main");
    await service.onEventsCommitted("w1", "w1:main", [storyEvent("e1", 1, "ITEM_ACQUIRED", "player")]);
    await service.onEventsCommitted("w1", "w1:main", [storyEvent("e2", 2, "ITEM_REMOVED", "player")]);
    await service.onEventsCommitted("w1", "w1:main", [storyEvent("e3", 3, "ITEM_ACQUIRED", "npc-1")]);
    const stories = (await memoriesRepository.byTimeline("w1:main")).filter((m) => m.category === "story");
    expect(stories).toHaveLength(3);
    expect(stories.every((m) => m.status === "active")).toBe(true);
  });

  it("批内相同 story 事实合并为一条（保留最后版本）", async () => {
    const service = new MemoryService();
    await service.load("w1", "w1:main");
    await service.onEventsCommitted("w1", "w1:main", [
      storyEvent("e1", 1, "ITEM_ACQUIRED", "player"),
      storyEvent("e2", 2, "ITEM_ACQUIRED", "player"),
    ]);
    const stories = (await memoriesRepository.byTimeline("w1:main")).filter((m) => m.category === "story");
    expect(stories).toHaveLength(1);
    expect(stories[0].sourceEventIds).toEqual(["e2"]);
    expect(stories[0].sourceSeq).toBe(2);
  });
});

describe("跨世界隔离（A3/B7）", () => {
  beforeEach(async () => { await resetDatabase(); });

  it("indexAddIfActive 拒绝非活动 scope 的记忆入索引", async () => {
    const service = new MemoryService();
    await service.load("w1", "w1:main");
    service.indexAddIfActive(makeRecord({ id: "foreign", worldId: "w2", timelineId: "w2:main" }));
    expect(service.index.get("foreign")).toBeUndefined();
    service.indexAddIfActive(makeRecord({ id: "local", worldId: "w1", timelineId: "w1:main" }));
    expect(service.index.get("local")).toBeDefined();
  });

  it("非活动 scope 的事件提交只落库不入索引", async () => {
    const service = new MemoryService();
    await service.load("w1", "w1:main");
    await service.onEventsCommitted("w2", "w2:main", [
      { ...storyEvent("e1", 1, "ITEM_ACQUIRED", "player"), timelineId: "w2:main" },
    ]);
    // 落库到 w2:main
    expect((await memoriesRepository.byTimeline("w2:main")).length).toBeGreaterThan(0);
    // w1 索引未被污染
    expect(service.index.all().every((m) => m.worldId === "w1")).toBe(true);
  });
});

describe("摘要器边界（B10）", () => {
  it("空事件返回 null 不落库", () => {
    expect(summarizeEvents({ worldId: "w1", timelineId: "t", events: [], createdAt: Date.now() })).toBeNull();
  });

  it("content 条目数与总字数有上限", () => {
    const events: GameEvent[] = [];
    for (let i = 0; i < 60; i++) {
      events.push({
        id: `e${i}`, timelineId: "t", turnId: `t${i}`, seq: i + 1, type: `TYPE_${i}`,
        targetIds: [], payload: { description: "很长的描述".repeat(20) }, occurredAt: i,
        sourceActionId: "a", rulesetVersion: 1, importance: "A",
      } as GameEvent);
    }
    const summary = summarizeEvents({ worldId: "w1", timelineId: "t", events, createdAt: Date.now() });
    expect(summary).not.toBeNull();
    expect(summary!.content.length).toBeLessThanOrEqual(1200 + 20);
    expect(summary!.content).toContain("未列出");
    expect(summary!.keyFacts.length).toBeLessThanOrEqual(30);
  });
});

describe("冲突检查器：承诺偏移与关键词匹配（A1）", () => {
  let state: GameState;

  function response(narration: string): AIStoryResponse {
    return { narration, dialogue: [], proposedEvents: [], continuityNotes: [] } as unknown as AIStoryResponse;
  }

  beforeEach(() => {
    const world = testWorld();
    state = createEmptyState(world, "main");
    instantiateQuests(state);
    const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
    player.timelineId = state.timelineId;
    state.characters.set(player.id, player);
    state.promises.push({ id: "p1", description: "替渔夫找回女儿", status: "pending" } as never);
  });

  it("长前缀之后的完成声明仍被检出（真实字符偏移而非数组下标）", () => {
    const prefix = "你穿过雨夜的街道，码头的灯笼在雾里摇晃，铁匠铺的炉火已经熄灭，远处传来几声犬吠，海风咸涩。";
    expect(prefix.length).toBeGreaterThan(40);
    const report = checkConflicts(response(`${prefix}「替渔夫找回女儿」这件事已经完成了。`), state);
    expect(report.ok).toBe(false);
    expect(report.conflicts[0].kind).toBe("promise_unfulfilled");
  });

  it("关键词部分重叠也能识别提及（不要求前 10 字逐字包含）", () => {
    // 叙述把承诺描述改写为自然语序（旧实现要求逐字包含必漏检），关键词覆盖 ≥50%
    const report = checkConflicts(response("渔夫的女儿已经被你找回，这桩承诺已经完成了。"), state);
    expect(report.conflicts.some((c) => c.kind === "promise_unfulfilled")).toBe(true);
  });

  it("完成声明在远处（超出上下文窗口）不误判", () => {
    const far = "x".repeat(120);
    const report = checkConflicts(response(`「替渔夫找回女儿」还悬着。${far}另一件事已经完成了。`), state);
    expect(report.conflicts.some((c) => c.kind === "promise_unfulfilled")).toBe(false);
  });
});
