/**
 * P0 回归：修复闸门。
 *
 * 修前 `repairTimeline` 在 `plan.lastValidSeq === 0`（连续前缀为空）时照样调用
 * `rollbackTimeline(..., 0)`，把整条时间线的事件、记忆、摘要、快照、叙事与待确认提议
 * 全部删光——一次「修复」变成不可逆的全量清除。现在：
 * - `planRepair` 额外给出 `executable`（保留前缀必须恰为 1..lastValidSeq 稠密，
 *   与 `rollbackTimeline` 的前置校验一致）；
 * - 不可执行的计划下 `repairTimeline` 拒绝**任何**删除（含摘要不符的过期快照）；
 * - `lastValidSeq === 0` 属于全量清除，必须显式 `allowFullWipe` 才执行。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { evaluateRepairExecutability, planRepair, repairTimeline, saveService } from "@/modules/save";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let worldId: string;
let timelineId: string;

async function setup(turns: number): Promise<void> {
  await resetDatabase();
  world = testWorld();
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
  worldId = world.id;
  timelineId = runtime.timelineId;
  const playerId = runtime.getPlayer()!.id;
  for (let i = 0; i < turns; i++) {
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
  }
}

/** 制造一个摘要不符的过期快照（修复流程会删除它） */
async function corruptLatestSnapshot(): Promise<string> {
  const snapshot = (await saveService.createManualSnapshot(worldId, timelineId))!;
  await snapshotsRepository.put({ ...snapshot, checksum: "corrupted" });
  return snapshot.id;
}

describe("修复闸门（P0-2）", () => {
  beforeEach(async () => {
    await setup(3);
  });

  it("删掉 seq 1 后连续前缀为空：计划标记为不可执行", async () => {
    const first = (await eventsRepository.byTimeline(timelineId)).find((e) => e.seq === 1)!;
    await eventsRepository.delete(first.id);

    const plan = await planRepair(worldId, timelineId);
    expect(plan.lastValidSeq).toBe(0);
    expect(plan.maxSeq).toBeGreaterThan(0);
    expect(plan.needed).toBe(true);
    expect(plan.executable).toBe(false);
    expect(plan.blockedReason).toMatch(/全部|全量/);
  });

  it("连续前缀为空时 repairTimeline 拒绝执行任何删除（事件与过期快照都保留）", async () => {
    const staleSnapshotId = await corruptLatestSnapshot();
    const first = (await eventsRepository.byTimeline(timelineId)).find((e) => e.seq === 1)!;
    await eventsRepository.delete(first.id);
    const eventsBefore = await eventsRepository.byTimeline(timelineId);
    const snapshotsBefore = await snapshotsRepository.byTimeline(timelineId);

    await expect(saveService.repair(worldId, timelineId)).rejects.toThrow(/导出|备份/);
    await expect(repairTimeline(worldId, timelineId)).rejects.toThrow(/导出|备份/);

    expect(await eventsRepository.byTimeline(timelineId)).toEqual(eventsBefore);
    expect((await snapshotsRepository.byTimeline(timelineId)).map((s) => s.id))
      .toEqual(snapshotsBefore.map((s) => s.id));
    expect(await snapshotsRepository.get(staleSnapshotId)).toBeDefined();
  });

  it("显式 allowFullWipe 时才允许全量清除", async () => {
    const first = (await eventsRepository.byTimeline(timelineId)).find((e) => e.seq === 1)!;
    await eventsRepository.delete(first.id);
    const eventsBefore = (await eventsRepository.byTimeline(timelineId)).length;
    expect(eventsBefore).toBeGreaterThan(0);

    const report = await repairTimeline(worldId, timelineId, { allowFullWipe: true });
    expect(report.repaired).toBeDefined();
    expect(report.repaired!.removedEvents).toBe(eventsBefore);
    expect(await eventsRepository.byTimeline(timelineId)).toHaveLength(0);
  });

  it("中间跳号（保留前缀稠密）仍可正常修复，只截断损坏尾部", async () => {
    const events = await eventsRepository.byTimeline(timelineId);
    const victim = events.find((e) => e.seq === 2)!;
    await eventsRepository.delete(victim.id);

    const plan = await planRepair(worldId, timelineId);
    expect(plan.lastValidSeq).toBe(1);
    expect(plan.executable).toBe(true);
    expect(plan.blockedReason).toBeUndefined();

    const report = await repairTimeline(worldId, timelineId);
    expect(report.repaired!.removedEvents).toBeGreaterThan(0);
    expect((await eventsRepository.byTimeline(timelineId)).map((e) => e.seq)).toEqual([1]);
  });

  it("健康时间线：executable 为 true 且无需修复，不删除任何数据", async () => {
    const plan = await planRepair(worldId, timelineId);
    expect(plan.needed).toBe(false);
    expect(plan.executable).toBe(true);
    const before = await eventsRepository.byTimeline(timelineId);
    await repairTimeline(worldId, timelineId);
    expect(await eventsRepository.byTimeline(timelineId)).toEqual(before);
  });

  it("evaluateRepairExecutability：保留前缀必须恰为 1..targetSeq 稠密", () => {
    const evts = (seqs: number[]): Array<{ seq: number }> => seqs.map((seq) => ({ seq }));
    expect(evaluateRepairExecutability(evts([1, 2, 3]), 3).executable).toBe(true);
    expect(evaluateRepairExecutability(evts([1, 3]), 1).executable).toBe(true);
    // 全量清除：还有事件但连续前缀为空
    expect(evaluateRepairExecutability(evts([2, 3]), 0).executable).toBe(false);
    // 保留前缀不稠密（重复 seq）：rollbackTimeline 会拒绝，计划同样不可执行
    expect(evaluateRepairExecutability(evts([1, 1, 2]), 2).executable).toBe(false);
    // 截断点超过实际最大 seq
    expect(evaluateRepairExecutability(evts([1, 2]), 5).executable).toBe(false);
    // 空时间线：没有可删的东西，视为可执行（无操作）
    expect(evaluateRepairExecutability(evts([]), 0).executable).toBe(true);
    expect(evaluateRepairExecutability(evts([2, 3]), 0).blockedReason).toMatch(/全量/);
  });
});
