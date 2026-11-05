/**
 * P0 回归：导出（collectSaveFile）必须在**单一 readonly 事务**内收集全部数据。
 *
 * 修前实现按仓库逐个开事务（世界 / 时间线 / 每条时间线的事件、记忆、摘要、快照、
 * 叙事 / 状态头 / 插件实例 / 插件数据 = 数十个独立事务），再对这个拼装结果签 checksum。
 * 任一事务之间发生并发写入（另一个标签页提交回合），导出的存档就会认证一个
 * 「现实中从未存在过」的混合快照：事件与状态头来自不同时间点。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { collectSaveFile, importSaveFile, saveService } from "@/modules/save";
import { validateSaveFile } from "@/modules/save/save-validator";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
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

interface TransactionCall {
  stores: string[];
  mode: IDBTransactionMode;
}

/** 记录导出期间创建的全部 IndexedDB 事务（store 名单与模式） */
async function withTransactionSpy<T>(run: () => Promise<T>): Promise<{ result: T; calls: TransactionCall[] }> {
  const calls: TransactionCall[] = [];
  const original = IDBDatabase.prototype.transaction;
  const spy = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    storeNames: string | string[],
    mode?: IDBTransactionMode,
    options?: IDBTransactionOptions,
  ) {
    calls.push({
      stores: (Array.isArray(storeNames) ? [...storeNames] : [storeNames]).map(String),
      mode: mode ?? "readonly",
    });
    return original.call(this, storeNames, mode ?? "readonly", options);
  } as IDBDatabase["transaction"]);
  try {
    return { result: await run(), calls };
  } finally {
    spy.mockRestore();
  }
}

describe("导出原子性（P0-1）", () => {
  beforeEach(async () => {
    await setup(2);
  });

  it("collectSaveFile 只开一个 readonly 事务，覆盖全部导出仓库", async () => {
    const { result: save, calls } = await withTransactionSpy(() => collectSaveFile(worldId, timelineId));

    expect(calls).toHaveLength(1);
    expect(calls[0].mode).toBe("readonly");
    for (const store of [
      "worlds", "timelines", "events", "memories", "summaries",
      "snapshots", "narrativeHistory", "gameStates", "plugins", "pluginData",
    ]) {
      expect(calls[0].stores).toContain(store);
    }
    expect(save.events.length).toBeGreaterThan(0);
    expect(save.world.id).toBe(worldId);
  });

  it("导出的权威状态与运行时加载结果一致（事务内预取后内存重建）", async () => {
    // 带一个有效快照，覆盖「快照 + 增量事件回放」的重建分支
    await saveService.createManualSnapshot(worldId, timelineId);
    const { result: save } = await withTransactionSpy(() => collectSaveFile(worldId, timelineId));
    const reference = (await GameRuntime.load(worldId, timelineId))!.serialize();

    expect(save.gameState.turnCount).toBe(reference.turnCount);
    expect(save.gameState.lastEventSeq).toBe(reference.lastEventSeq);
    expect(save.gameState.worldTime).toBe(reference.worldTime);
    expect(save.gameState.rulesetVersion).toBe(reference.rulesetVersion);
    expect(save.meta.turnCount).toBe(reference.turnCount);
    expect(save.gameState.characters.map((c) => c.id).sort()).toEqual(reference.characters.map((c) => c.id).sort());
    expect(save.gameState.quests.map((q) => q.id).sort()).toEqual(reference.quests.map((q) => q.id).sort());
    expect(save.gameState.locations.map((l) => l.locationId).sort())
      .toEqual(reference.locations.map((l) => l.locationId).sort());
    expect(save.gameState.pendingLoot ?? []).toEqual(reference.pendingLoot ?? []);
    expect(save.gameState.combatSession ?? null).toEqual(reference.combatSession ?? null);
  });

  it("单事务导出的存档通过校验并可完整导入", async () => {
    const save = await collectSaveFile(worldId, timelineId);
    const json = JSON.stringify(save);

    const { validation } = await validateSaveFile(json);
    expect(validation.errors).toEqual([]);
    expect(validation.ok).toBe(true);

    const imported = await importSaveFile(json);
    const restored = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    expect(restored.getState().turnCount).toBe(runtime.getState().turnCount);
    expect(restored.getState().lastEventSeq).toBe(save.gameState.lastEventSeq);
  });

  it("没有状态头的时间线仍可导出（内存重建回退到空状态 + 事件回放）", async () => {
    await gameStatesRepository.delete(`${worldId}:${timelineId}`);
    const { result: save, calls } = await withTransactionSpy(() => collectSaveFile(worldId, timelineId));
    expect(calls).toHaveLength(1);
    expect(save.events.length).toBeGreaterThan(0);
    expect(save.gameState.characters.length).toBeGreaterThan(0);
  });
});
