/**
 * 阶段 6 验收：快照、回档、分支、完整性、导出导入。
 */

import { describe, expect, it, beforeEach, vi } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import * as recovery from "@/modules/engine/timeline-recovery";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { pluginDataRepository, pluginDataId } from "@/db/repositories/plugin-data-repository";
import { createPluginStorage } from "@/modules/plugin/plugin-storage";
import { checksumOf } from "@/db/checksum";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { memoryService } from "@/modules/memory/memory-service";
import { extractMemoriesFromEvent } from "@/modules/memory/memory-extractors";
import {
  attachSnapshotPolicy,
  checkTimelineIntegrity,
  createBranch,
  exportSaveJson,
  importSaveFile,
  listSnapshots,
  repairTimeline,
  rollbackTimeline,
  saveService,
  validateSaveFile,
} from "@/modules/save";
import type { MemoryRecord, SaveFile, SummaryRecord, WorldDefinition } from "@/types";
import type { AiConfig } from "@/types/ai";
import { computeSaveChecksum } from "@/modules/save/save-validator";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let worldId: string;
let timelineId: string;
const gold = () => world.currencies[0].id;

async function setup(turns = 0): Promise<void> {
  await resetDatabase();
  world = testWorld();
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
  playerId = runtime.getPlayer()!.id;
  worldId = world.id;
  timelineId = runtime.timelineId;
  for (let i = 0; i < turns; i++) {
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
  }
}

/** Insert a real concurrent write after the scoped readonly transaction has supplied its inputs. */
function changeDuringRecovery(write: () => Promise<unknown>) {
  const restore = recovery.restoreTimelineState;
  return vi.spyOn(recovery, "restoreTimelineState").mockImplementationOnce(async (input) => {
    await write();
    return restore(input);
  });
}

describe("存档系统：快照 / 回档 / 分支 / 完整性 / 导入导出", () => {
  beforeEach(async () => {
    await setup(0);
  });

  it.each(["main", "branch"])("导出 %s 时保留所有时间线事件和父分支", async (selected) => {
    await setup(2);
    const branch = await createBranch(worldId, timelineId, runtime.getState().lastEventSeq, { label: "分支" });
    const originalMainEvents = await eventsRepository.byTimeline(timelineId);
    const originalBranchEvents = await eventsRepository.byTimeline(branch.id);
    const imported = await importSaveFile(await exportSaveJson(worldId, selected === "main" ? timelineId : branch.id));
    const timelines = await timelinesRepository.byWorld(imported.worldId);
    const copiedBranch = timelines.find((item) => item.label === "分支")!;
    const copiedMain = timelines.find((item) => !item.parentTimelineId)!;
    expect(copiedBranch.parentTimelineId).toBe(copiedMain.id);
    expect(imported.timelineId).toBe(selected === "main" ? copiedMain.id : copiedBranch.id);
    expect((await eventsRepository.byTimeline(copiedMain.id)).length).toBe(originalMainEvents.length);
    expect((await eventsRepository.byTimeline(copiedBranch.id)).length).toBe(originalBranchEvents.length);
    expect((await GameRuntime.load(imported.worldId, copiedBranch.id))?.getState().turnCount).toBe(2);
  });

  it("并发标签页提交同一事件序号时提示刷新并保留已提交记录", async () => {
    const second = (await GameRuntime.load(worldId, timelineId))!;
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    await expect(second.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } })).rejects.toThrow("请刷新页面");
    expect((await GameRuntime.load(worldId, timelineId))?.getState().turnCount).toBe(1);
  });

  it("回档读事件后另一标签提交，拒绝使用过期事件链并保留新提交", async () => {
    await setup(2);
    const originalRead = eventsRepository.byTimeline.bind(eventsRepository);
    const before = await originalRead(timelineId);
    const spy = changeDuringRecovery(() => runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }));
    try {
      await expect(rollbackTimeline(worldId, timelineId, before[0].seq)).rejects.toThrow(/其他标签页/);
    } finally {
      spy.mockRestore();
    }
    const actual = await originalRead(timelineId);
    expect(actual.length).toBeGreaterThan(before.length);
    expect(actual.slice(0, before.length)).toEqual(before);
    expect(actual.map((event) => event.seq)).toEqual(actual.map((_, index) => index + 1));
    expect((await gameStatesRepository.getHead(worldId, timelineId))?.lastEventSeq).toBe(actual.at(-1)?.seq);
    expect((await GameRuntime.load(worldId, timelineId))?.getState().turnCount).toBe(3);
  });

  it("回档读事件后同序号事件被替换，事务检测 ABA 并保留新事件链", async () => {
    await setup(2);
    const originalRead = eventsRepository.byTimeline.bind(eventsRepository);
    const before = await originalRead(timelineId);
    const last = before.at(-1)!;
    const spy = changeDuringRecovery(async () => {
      await eventsRepository.delete(last.id);
      await eventsRepository.put({ ...last, id: `${last.id}-replacement` });
    });
    try {
      await expect(rollbackTimeline(worldId, timelineId, before[0].seq)).rejects.toThrow(/其他标签页/);
    } finally {
      spy.mockRestore();
    }
    const actual = await originalRead(timelineId);
    expect(actual.length).toBe(before.length);
    expect(actual.at(-1)?.id).toBe(`${last.id}-replacement`);
    expect(actual.at(-1)?.seq).toBe(last.seq);
    expect((await gameStatesRepository.getHead(worldId, timelineId))?.lastEventSeq).toBe(last.seq);
  });

  it("事件链不连续时拒绝回档，避免用损坏日志改写状态头", async () => {
    await setup(2);
    const all = await eventsRepository.byTimeline(timelineId);
    await eventsRepository.delete(all[1].id);
    const damaged = await eventsRepository.byTimeline(timelineId);
    const head = await gameStatesRepository.getHead(worldId, timelineId);
    await expect(rollbackTimeline(worldId, timelineId, all[0].seq)).rejects.toThrow(/检查完整性/);
    expect(await eventsRepository.byTimeline(timelineId)).toEqual(damaged);
    expect(await gameStatesRepository.getHead(worldId, timelineId)).toEqual(head);
  });

  it("修复损坏事件链时仍拒绝读取后的并发修改", async () => {
    await setup(2);
    const originalRead = eventsRepository.byTimeline.bind(eventsRepository);
    const events = await originalRead(timelineId);
    await eventsRepository.delete(events[1].id);
    const last = events.at(-1)!;
    const spy = changeDuringRecovery(async () => {
      await eventsRepository.delete(last.id);
      await eventsRepository.put({ ...last, id: `${last.id}-concurrent` });
    });
    try {
      await expect(rollbackTimeline(worldId, timelineId, events[0].seq, { repairDamagedLog: true })).rejects.toThrow(/其他标签页/);
    } finally {
      spy.mockRestore();
    }
    const actual = await originalRead(timelineId);
    expect(actual.at(-1)?.id).toBe(`${last.id}-concurrent`);
    expect((await gameStatesRepository.getHead(worldId, timelineId))?.lastEventSeq).toBe(last.seq);
  });

  it("回档过程写入失败时事件、快照和状态头均不变", async () => {
    await setup(2);
    const target = (await eventsRepository.byTimeline(timelineId))[0].seq;
    const snapshot = (await saveService.createManualSnapshot(worldId, timelineId))!;
    const eventsBefore = await eventsRepository.byTimeline(timelineId);
    const headBefore = await gameStatesRepository.getHead(worldId, timelineId);
    const originalDelete = IDBObjectStore.prototype.delete;
    const spy = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (this: IDBObjectStore, key) {
      if (this.name === "snapshots") throw new Error("模拟快照删除失败");
      return originalDelete.call(this, key);
    });
    try {
      await expect(rollbackTimeline(worldId, timelineId, target)).rejects.toThrow("模拟快照删除失败");
    } finally {
      spy.mockRestore();
    }
    expect(await eventsRepository.byTimeline(timelineId)).toEqual(eventsBefore);
    expect(await gameStatesRepository.getHead(worldId, timelineId)).toEqual(headBefore);
    expect(await snapshotsRepository.get(snapshot.id)).toBeDefined();
  });

  it("插件数据含冒号的键可导出后导入", async () => {
    const storage = createPluginStorage("test.plugin").forWorld(worldId);
    await storage.set("user:123", { value: "safe" });
    await storage.set("__proto__", { safe: true });
    await expect(storage.set("too-large", "x".repeat(65537))).rejects.toThrow("超过大小限制");
    const imported = await importSaveFile(await exportSaveJson(worldId, timelineId));
    expect((await pluginDataRepository.get(pluginDataId(imported.worldId, "test.plugin", "user:123")))?.value).toEqual({ value: "safe" });
    expect((await pluginDataRepository.get(pluginDataId(imported.worldId, "test.plugin", "__proto__")))?.value).toEqual({ safe: true });
  });

  it("回档或分支删除未来取代者后恢复旧记忆", async () => {
    await runtime.submit({ type: "attempt", actorId: playerId, parameters: { intent: "查看大门" } });
    const cutoff = runtime.getState().lastEventSeq;
    await runtime.submit({ type: "attempt", actorId: playerId, parameters: { intent: "查看走廊" } });
    const events = (await eventsRepository.byTimeline(timelineId)).filter((event) => event.type === "PLAYER_INTENT_DECLARED");
    expect(events).toHaveLength(2);
    const input = extractMemoriesFromEvent(events[0])[0];
    const base = { ...input, worldId, timelineId, relatedEntityIds: input.relatedEntityIds ?? [], tags: input.tags ?? [],
      confidence: 1, factKind: input.factKind ?? "certain" as const, createdAt: 1 };
    await memoriesRepository.put({ ...base, id: "older", status: "superseded", supersededBy: "newer", validUntil: 999, sourceEventIds: [events[0].id] });
    await memoriesRepository.put({ ...base, id: "newer", status: "active", sourceEventIds: [events[1].id] });
    const branch = await createBranch(worldId, timelineId, cutoff);
    const copied = (await memoriesRepository.byTimeline(branch.id)).find((memory) => memory.content === input.content);
    expect(copied?.status).toBe("active");
    expect(copied?.supersededBy).toBeUndefined();
    await rollbackTimeline(worldId, timelineId, cutoff);
    expect(await memoriesRepository.get("newer")).toBeUndefined();
    expect(await memoriesRepository.get("older")).toMatchObject({ status: "active", supersededBy: undefined, validUntil: undefined });
  });

  it("快照策略：每 25 回合周期性快照 + 手动快照", async () => {
    await setup(24);
    attachSnapshotPolicy(runtime);
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }); // 第 25 回合
    const snaps = await listSnapshots(timelineId);
    expect(snaps.some((s) => s.trigger === "periodic")).toBe(true);
    expect(snaps[0].seq).toBe(runtime.getState().lastEventSeq);

    // 手动快照
    const manual = await saveService.createManualSnapshot(worldId, timelineId);
    expect(manual?.trigger).toBe("manual");
  });

  it("损坏快照被加载时跳过（回退到事件回放）", async () => {
    await setup(3);
    const snapshot = await saveService.createManualSnapshot(worldId, timelineId);
    expect(snapshot).not.toBeNull();
    // 篡改快照摘要
    await snapshotsRepository.put({ ...snapshot!, checksum: "corrupted" });
    const reloaded = await GameRuntime.load(worldId, timelineId);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.getState().turnCount).toBe(3);
  });

  it("摘要正确但奖励清单结构损坏的快照仍会跳过并回放日志", async () => {
    await setup(3);
    const snapshot = (await saveService.createManualSnapshot(worldId, timelineId))!;
    const damaged = structuredClone(snapshot.state);
    damaged.pendingLoot = [{ id: "broken" } as NonNullable<typeof damaged.pendingLoot>[number]];
    await snapshotsRepository.put({ ...snapshot, state: damaged, checksum: await checksumOf(damaged) });
    const reloaded = (await GameRuntime.load(worldId, timelineId))!;
    expect(reloaded.getState().turnCount).toBe(3);
    expect(reloaded.getState().pendingLoot.size).toBe(0);
  });

  it.each(["checksum", "malformed-with-valid-checksum", "malformed-with-invalid-checksum", "invalid-loot-with-valid-checksum"])("导入时跳过损坏快照（%s），保留有效快照并恢复事件", async kind => {
    await setup(3);
    const good = (await saveService.createManualSnapshot(worldId, timelineId))!;
    const damaged = structuredClone(good);
    damaged.id = "broken-history-snapshot";
    if (kind.startsWith("malformed")) (damaged.state as unknown as Record<string, unknown>).characters = null;
    if (kind === "invalid-loot-with-valid-checksum") damaged.state.pendingLoot = [{ id: "broken" } as NonNullable<typeof damaged.state.pendingLoot>[number]];
    damaged.checksum = kind.endsWith("with-valid-checksum") ? await checksumOf(damaged.state) : "invalid-checksum";
    await snapshotsRepository.put(damaged);

    const json = await exportSaveJson(worldId, timelineId);
    const imported = await importSaveFile(json);
    expect(imported.warnings.join("；")).toContain("跳过 1 个损坏的历史快照");
    const importedSnapshots = await snapshotsRepository.byTimeline(imported.timelineId);
    expect(importedSnapshots).toHaveLength(1);
    expect(await checksumOf(importedSnapshots[0].state)).toBe(importedSnapshots[0].checksum);
    const restored = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    expect(restored.getState().turnCount).toBe(3);
    expect(restored.getState().lastEventSeq).toBe(runtime.getState().lastEventSeq);
    expect(await snapshotsRepository.get(damaged.id)).toEqual(damaged);
  });

  it("所有历史快照损坏时导入副本仍能完全重放事件日志", async () => {
    await setup(3);
    const snapshot = (await saveService.createManualSnapshot(worldId, timelineId))!;
    (snapshot.state as unknown as Record<string, unknown>).characters = null;
    snapshot.checksum = await checksumOf(snapshot.state);
    await snapshotsRepository.put(snapshot);
    const imported = await importSaveFile(await exportSaveJson(worldId, timelineId));
    expect(imported.warnings.join("；")).toContain("跳过 1 个损坏的历史快照");
    expect(await snapshotsRepository.byTimeline(imported.timelineId)).toHaveLength(0);
    const restored = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    expect(restored.getState().turnCount).toBe(3);
    expect(restored.getState().lastEventSeq).toBe(runtime.getState().lastEventSeq);
  });

  it("回档：状态与 NPC 认知恢复到目标 seq，其后事件被删除", async () => {
    await setup(1); // turn 1
    const npc = createNpcCharacter(world, timelineId, { name: "知情者", locationId: world.locations[0].id });
    npc.knowledge = [{ factId: "secret_fact", sourceEventId: "evt-placeholder", knowledgeKind: "certain", learnedAt: 0 }];
    await runtime.spawnCharacter(npc); // 系统行动，不计回合
    const targetSeq = runtime.getState().lastEventSeq;
    const turnAtTarget = runtime.getState().turnCount;
    const locationAtTarget = runtime.getPlayer()!.locationId;

    // 继续：移动 + 休息
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 2 } });
    expect(runtime.getPlayer()!.locationId).toBe(world.locations[1].id);

    const result = await rollbackTimeline(worldId, timelineId, targetSeq);
    expect(result.removedEvents).toBeGreaterThan(0);
    expect(result.restoredSeq).toBe(targetSeq);

    const reloaded = (await GameRuntime.load(worldId, timelineId))!;
    expect(reloaded.getState().lastEventSeq).toBe(targetSeq);
    expect(reloaded.getState().turnCount).toBe(turnAtTarget);
    expect(reloaded.getPlayer()!.locationId).toBe(locationAtTarget);
    const restoredNpc = reloaded.getState().characters.get(npc.id)!;
    expect(restoredNpc).toBeTruthy();
    expect(restoredNpc.knowledge.some((k) => k.factId === "secret_fact")).toBe(true);
  });

  it("回档：引用被删事件的记忆被移除，保留记忆的来源事件均存在", async () => {
    await setup(0);
    memoryService.index.clear();
    await memoryService.load(worldId, timelineId);
    runtime.onAfterCommit(async (events) => {
      await memoryService.onEventsCommitted(worldId, timelineId, events);
    });
    const seqBeforeItem = runtime.getState().lastEventSeq; // 玩家 spawn 之后
    const potion = world.items.find((i) => i.name === "治疗药水")!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 1 } });
    expect(memoryService.allMemories().length).toBeGreaterThan(0);
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });

    await rollbackTimeline(worldId, timelineId, seqBeforeItem);
    const remaining = await memoriesRepository.byTimeline(timelineId);
    expect(remaining.length).toBe(0);

    // 回档后运行时与记忆索引均已被重建：重新加载并重新挂载记忆抽取
    runtime = (await GameRuntime.load(worldId, timelineId))!;
    memoryService.index.clear();
    await memoryService.load(worldId, timelineId);
    runtime.onAfterCommit(async (events) => {
      await memoryService.onEventsCommitted(worldId, timelineId, events);
    });
    // 再制造一条记忆并确认保留来源有效
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 1 } });
    const after = await memoriesRepository.byTimeline(timelineId);
    expect(after.length).toBeGreaterThan(0);
    const eventIds = new Set((await eventsRepository.byTimeline(timelineId)).map((e) => e.id));
    for (const memory of after) {
      for (const eventId of memory.sourceEventIds) expect(eventIds.has(eventId)).toBe(true);
    }
  });

  it("分支：互不污染、不泄漏未来事件", async () => {
    await setup(3);
    const parentBefore = await eventsRepository.byTimeline(timelineId);
    const maxSeq = parentBefore.reduce((max, e) => Math.max(max, e.seq), 0);
    const branchSeq = Math.max(1, Math.floor(maxSeq / 2));

    const branch = await createBranch(worldId, timelineId, branchSeq, { label: "分支 A" });
    expect(branch.parentTimelineId).toBe(timelineId);
    expect(branch.branchFromSeq).toBe(branchSeq);

    const branchEvents = await eventsRepository.byTimeline(branch.id);
    expect(branchEvents.every((e) => e.seq <= branchSeq)).toBe(true);
    expect(branchEvents.length).toBe(parentBefore.filter((e) => e.seq <= branchSeq).length);
    // 事件 ID 全新，不共享未来事件
    const parentIds = new Set(parentBefore.map((e) => e.id));
    expect(branchEvents.every((e) => !parentIds.has(e.id))).toBe(true);

    // 父时间线不受影响
    const parentAfter = await eventsRepository.byTimeline(timelineId);
    expect(parentAfter.map((e) => e.id).sort()).toEqual(parentBefore.map((e) => e.id).sort());

    // 在分支上继续行动：只写入分支
    const branchRuntime = (await GameRuntime.load(worldId, branch.id))!;
    expect(branchRuntime).not.toBeNull();
    await branchRuntime.submit({ type: "rest", actorId: branchRuntime.getPlayer()!.id, parameters: { hours: 1 } });
    const branchEvents2 = await eventsRepository.byTimeline(branch.id);
    expect(branchEvents2.some((e) => e.seq === branchSeq + 1)).toBe(true);
    const parentFinal = await eventsRepository.byTimeline(timelineId);
    expect(parentFinal.length).toBe(parentBefore.length);
  });

  it("分支忽略损坏或与源事件身份不符的快照，选用前一个有效快照", async () => {
    const previous = (await saveService.createManualSnapshot(worldId, timelineId))!;
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 2 } });
    const latest = (await saveService.createManualSnapshot(worldId, timelineId))!;
    const wrongSource = { ...latest, id: "wrong-source", sourceEventId: "other-event" };
    const damaged = structuredClone(latest);
    damaged.state.characters.find((character) => character.id === playerId)!.name = "错误的快照内容";
    await snapshotsRepository.putMany([wrongSource, damaged]);

    const branch = await createBranch(worldId, timelineId, latest.seq);
    const [copied] = await snapshotsRepository.byTimeline(branch.id);
    const restored = await GameRuntime.load(worldId, branch.id);
    expect(copied.seq).toBe(previous.seq);
    expect(copied.sourceEventId).toBe((await eventsRepository.byTimeline(branch.id)).find((event) => event.seq === previous.seq)?.id);
    expect(restored?.getPlayer()?.name).toBe(runtime.getPlayer()?.name);
    expect(restored?.getState().worldTime).toBe(runtime.getState().worldTime);
  });

  it("源时间线在分支准备后被其他标签更新时拒绝发布", async () => {
    const sourceSeq = runtime.getState().lastEventSeq;
    const spy = changeDuringRecovery(() => runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }));
    try {
      await expect(createBranch(worldId, timelineId, sourceSeq)).rejects.toThrow(/其他标签页/);
    } finally {
      spy.mockRestore();
    }
    expect(await timelinesRepository.byWorld(worldId)).toHaveLength(1);
    expect((await gameStatesRepository.getHead(worldId, timelineId))?.lastEventSeq).toBeGreaterThan(sourceSeq);
  });

  it("分支最后的事件写入失败时不发布时间线或关联记录", async () => {
    const before = await eventsRepository.byTimeline(timelineId);
    const headCount = await gameStatesRepository.count();
    const add = IDBObjectStore.prototype.add;
    const failure = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === "events") throw new Error("模拟分支事件写入失败");
      return add.call(this, value, key);
    });
    try {
      await expect(createBranch(worldId, timelineId, before.at(-1)!.seq)).rejects.toThrow(/模拟分支事件写入失败/);
    } finally {
      failure.mockRestore();
    }
    expect(await timelinesRepository.byWorld(worldId)).toHaveLength(1);
    expect(await gameStatesRepository.count()).toBe(headCount);
    expect(await eventsRepository.byTimeline(timelineId)).toEqual(before);
  });

  it("分支只复制完整落在事件范围内的摘要，并重映射保留的来源", async () => {
    await setup(3);
    const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
    const first = events[0];
    const branchSeq = events[Math.floor(events.length / 2)].seq;
    const lastSeq = events.at(-1)!.seq;
    expect(branchSeq).toBeLessThan(lastSeq);
    const makeSummary = (id: string, fromSeq: number, toSeq: number, sourceEventIds: string[]): SummaryRecord => ({
      id, worldId, timelineId, fromSeq, toSeq, sourceEventIds,
      turnRange: [first.turnId, events.at(-1)!.turnId], content: id, keyFacts: [], createdAt: 1,
    });
    const summaries = [
      makeSummary("past", first.seq, branchSeq, [first.id]),
      makeSummary("cross-no-source", branchSeq, lastSeq, []),
      makeSummary("cross-old-source", branchSeq, lastSeq, [first.id]),
      makeSummary("future-no-source", branchSeq + 1, lastSeq, []),
      makeSummary("past-head", lastSeq, lastSeq + 5, []),
    ];
    await summariesRepository.putMany(summaries);

    const branch = await createBranch(worldId, timelineId, branchSeq);
    const copies = await summariesRepository.byTimeline(branch.id);
    expect(copies.map((summary) => summary.content)).toEqual(["past"]);
    const branchEvents = await eventsRepository.byTimeline(branch.id);
    expect(copies[0].sourceEventIds).toEqual([branchEvents.find((event) => event.seq === first.seq)!.id]);
    expect(copies[0].sourceEventIds).not.toContain(first.id);
    expect((await summariesRepository.byTimeline(timelineId)).map((summary) => summary.id).sort()).toEqual(summaries.map((summary) => summary.id).sort());

    // An out-of-range branch request must not copy a summary past the actual event head either.
    const wholeBranch = await createBranch(worldId, timelineId, lastSeq + 10);
    const wholeCopies = await summariesRepository.byTimeline(wholeBranch.id);
    expect(wholeCopies.map((summary) => summary.content).sort()).toEqual(["cross-no-source", "cross-old-source", "future-no-source", "past"].sort());
  });

  it("导出不含 API 密钥；八步校验；篡改被拒；导入为新副本且状态一致", async () => {
    await setup(2);
    memoryService.index.clear();
    await memoryService.load(worldId, timelineId);
    runtime.onAfterCommit(async (events) => {
      await memoryService.onEventsCommitted(worldId, timelineId, events);
    });
    const potion = world.items.find((i) => i.name === "治疗药水")!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 1 } });

    const aiConfig: AiConfig = {
      id: "ai-1",
      providerName: "openai",
      apiBaseUrl: "https://example.com",
      apiKey: "sk-SECRET-LEAK-123",
      apiKeyStorage: "local",
      modelName: "gpt-x",
      requestTimeoutMs: 1000,
      maxOutputTokens: 100,
      temperature: 0.7,
      topP: 1,
      streaming: false,
      jsonMode: true,
      customHeaders: {},
      extraParams: {},
      modelProfile: {
        id: "m1",
        providerId: "openai",
        modelName: "gpt-x",
        supportsJsonMode: true,
        supportsPromptCaching: "unknown",
        supportsStreaming: false,
        currency: "USD",
      },
      cacheConfig: { supportsCaching: "unknown" },
      createdAt: 1,
      updatedAt: 1,
    };
    await aiConfigsRepository.put(aiConfig);

    const json = await exportSaveJson(worldId, timelineId);
    expect(json.includes("sk-SECRET-LEAK-123")).toBe(false);
    expect(json.includes("aiConfigs")).toBe(false);

    const validation = await validateSaveFile(json);
    expect(validation.validation.ok).toBe(true);
    expect(validation.validation.preview?.eventCount).toBeGreaterThan(0);

    // 篡改 → 校验失败
    const tampered = JSON.parse(json) as Record<string, unknown>;
    (tampered.gameState as Record<string, unknown>).turnCount = 999;
    const bad = await validateSaveFile(tampered);
    expect(bad.validation.ok).toBe(false);

    // 损坏文件被拒且不影响现有存档
    await expect(importSaveFile('{ "formatVersion": 1, "world": {} }')).rejects.toThrow();
    expect(await GameRuntime.load(worldId, timelineId)).not.toBeNull();

    // 导入（世界 ID 冲突 → 副本）
    const before = runtime.getState();
    const imported = await importSaveFile(json);
    expect(imported.renamed).toBe(true);
    expect(imported.worldId).not.toBe(worldId);

    const importedRuntime = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    expect(importedRuntime.getState().turnCount).toBe(before.turnCount);
    expect(importedRuntime.getPlayer()!.locationId).toBe(runtime.getPlayer()!.locationId);
    expect(importedRuntime.getPlayer()!.currencies[gold()]).toBe(runtime.getPlayer()!.currencies[gold()]);
    const importedMemories = await memoriesRepository.byTimeline(imported.timelineId);
    expect(importedMemories.length).toBeGreaterThan(0);
  });

  it("导出和导入完整保留所有时间线及重映射的父子关系", async () => {
    await setup(3);
    const branch = await createBranch(worldId, timelineId, runtime.getState().lastEventSeq, { label: "分支" });
    const branchRuntime = (await GameRuntime.load(worldId, branch.id))!;
    await branchRuntime.submit({ type: "rest", actorId: playerId, parameters: { hours: 2 } });

    const exported = JSON.parse(await exportSaveJson(worldId, branch.id)) as SaveFile;
    expect(exported.meta.allTimelinesIncluded).toBe(true);
    expect(exported.events.filter((event) => event.timelineId === timelineId)).toHaveLength((await eventsRepository.byTimeline(timelineId)).length);
    expect((await validateSaveFile(exported)).validation.ok).toBe(true);
    const imported = await importSaveFile(exported);
    const importedTimelines = await timelinesRepository.byWorld(imported.worldId);
    expect(importedTimelines).toHaveLength(2);
    const importedBranch = importedTimelines.find((timeline) => timeline.id === imported.timelineId)!;
    const importedParent = importedTimelines.find((timeline) => timeline.id !== imported.timelineId)!;
    expect(importedBranch.parentTimelineId).toBe(importedParent.id);
    expect((await GameRuntime.load(imported.worldId, importedParent.id))!.getState().turnCount).toBe(3);
    expect((await GameRuntime.load(imported.worldId, importedBranch.id))!.getState().turnCount).toBe(4);
  });

  it("旧存档的其他时间线空元数据不会导入成伪造的空历史", async () => {
    await setup(2);
    const branch = await createBranch(worldId, timelineId, runtime.getState().lastEventSeq);
    const save = JSON.parse(await exportSaveJson(worldId, branch.id)) as SaveFile;
    save.formatVersion = 3;
    delete save.meta.allTimelinesIncluded;
    save.events = save.events.filter((record) => record.timelineId === branch.id);
    save.memories = save.memories.filter((record) => record.timelineId === branch.id);
    save.summaries = save.summaries.filter((record) => record.timelineId === branch.id);
    save.snapshots = save.snapshots.filter((record) => record.timelineId === branch.id);
    save.narrativeHistory = save.narrativeHistory.filter((record) => record.timelineId === branch.id);
    save.checksum = await computeSaveChecksum(save);
    const imported = await importSaveFile(save);
    const importedTimelines = await timelinesRepository.byWorld(imported.worldId);
    expect(importedTimelines).toHaveLength(1);
    expect(importedTimelines[0].parentTimelineId).toBeUndefined();
    expect(imported.warnings.join("；")).toContain("旧版存档未包含");
  });

  it("导入、分支与回档正确处理记忆的取代链", async () => {
    await setup(2);
    const events = (await eventsRepository.byTimeline(timelineId)).sort((a, b) => a.seq - b.seq);
    const first = events[0];
    const last = events[events.length - 1];
    const old: MemoryRecord = {
      id: "old-memory", worldId, timelineId, category: "test", subjectIds: [], relatedEntityIds: [],
      content: "旧记忆", sourceEventIds: [first.id], confidence: 1, importance: 0.5, importanceLevel: "A",
      factKind: "certain", createdAt: 1, validFrom: 0, validUntil: 2, status: "superseded", supersededBy: "new-memory", tags: [],
    };
    const next: MemoryRecord = { ...old, id: "new-memory", content: "新记忆", sourceEventIds: [last.id], createdAt: 2, status: "active", supersededBy: undefined, validUntil: undefined };
    await memoriesRepository.putMany([old, next]);

    const imported = await importSaveFile(await exportSaveJson(worldId, timelineId));
    const importedMemories = await memoriesRepository.byTimeline(imported.timelineId);
    const importedOld = importedMemories.find((memory) => memory.content === old.content)!;
    const importedNew = importedMemories.find((memory) => memory.content === next.content)!;
    expect(importedOld.supersededBy).toBe(importedNew.id);
    expect(importedOld.supersededBy).not.toBe(next.id);

    const branch = await createBranch(worldId, timelineId, first.seq);
    const branchMemories = await memoriesRepository.byTimeline(branch.id);
    expect(branchMemories).toHaveLength(1);
    expect(branchMemories[0]).toMatchObject({ content: old.content, status: "active", supersededBy: undefined, validUntil: undefined });
    await rollbackTimeline(worldId, timelineId, first.seq);
    const retained = await memoriesRepository.byTimeline(timelineId);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ content: old.content, status: "active", supersededBy: undefined, validUntil: undefined });
  });

  it("完整性校验与修复：seq 断裂被定位并截断到连续前缀", async () => {
    await setup(3);
    const report = await checkTimelineIntegrity(worldId, timelineId);
    expect(report.ok).toBe(true);

    const events = await eventsRepository.byTimeline(timelineId);
    const victim = events.find((e) => e.seq === 2)!;
    await eventsRepository.delete(victim.id);

    const broken = await checkTimelineIntegrity(worldId, timelineId);
    expect(broken.ok).toBe(false);
    expect(broken.problems.some((p) => p.code === "seq_gap")).toBe(true);

    const repaired = await repairTimeline(worldId, timelineId);
    expect(repaired.ok).toBe(true);
    expect(repaired.repaired!.removedEvents).toBeGreaterThan(0);

    const after = await eventsRepository.byTimeline(timelineId);
    expect(after.map((e) => e.seq).sort((a, b) => a - b)).toEqual([1]);
  });

  it("P1-8：回档清理待确认 AI 提议（防旧卡片落进已回档的时间线）", async () => {
    await setup(3);
    const { aiProposalsRepository } = await import("@/db/repositories/ai-proposals-repository");
    const record = {
      id: "prop-rollback-1",
      worldId,
      timelineId,
      turnId: "turn-3",
      batchActionId: "ai-prop-turn-3",
      index: 0,
      event: { type: "GOLD_CHANGED", payload: { currencyId: gold(), delta: 10, reason: "测试" }, reason: "测试", importance: "B" as const },
      tier: "confirm" as const,
      confirmPrompt: "确认执行？",
      status: "pending" as const,
      createdAt: Date.now(),
    };
    await aiProposalsRepository.put(record);
    expect((await aiProposalsRepository.pendingByTimeline(timelineId)).length).toBe(1);

    const result = await rollbackTimeline(worldId, timelineId, 1);
    expect(result.removedProposals).toBe(1);
    expect((await aiProposalsRepository.pendingByTimeline(timelineId)).length).toBe(0);
  });

  it("P1-3 修复计划：只读、区分跳号与内容损坏、说明将删除的数据", async () => {
    await setup(3);
    const events = await eventsRepository.byTimeline(timelineId);
    const victim = events.find((e) => e.seq === 2)!;
    await eventsRepository.delete(victim.id);
    const beforePlanning = (await eventsRepository.byTimeline(timelineId)).length;

    const plan = await saveService.planRepair(worldId, timelineId);
    // 只读：计划生成不删任何事件
    expect((await eventsRepository.byTimeline(timelineId)).length).toBe(beforePlanning);
    expect(plan.needed).toBe(true);
    expect(plan.lastValidSeq).toBe(1);
    expect(plan.removedEventCount).toBeGreaterThan(0);
    // 跳号被单独归类（结构性），不与内容损坏混在一起
    expect(plan.chainProblems.some((p) => /seq 不连续/.test(p))).toBe(true);
    expect(plan.contentProblems.every((p) => p.code !== "seq_gap")).toBe(true);

    // 正常时间线：无需修复
    await setup(3);
    const clean = await saveService.planRepair(worldId, timelineId);
    expect(clean.needed).toBe(false);
    expect(clean.chainProblems).toHaveLength(0);
    expect(clean.removedEventCount).toBe(0);
  });
});
