/**
 * 存档导入加固（P1-2 / P2-12）：
 * - 事件载荷 Schema 校验 + 内存试重放：畸形载荷在写入前被拦截；
 * - 写入失败按清单回滚：不留下「合法前缀 + 无状态头」的半完成存档；
 * - 插件数据限额与键约束：拒绝键碰撞与巨量写入。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { pluginDataRepository, legacyPluginDataId, pluginDataId } from "@/db/repositories/plugin-data-repository";
import { saveSlotsRepository } from "@/db/repositories/save-slots-repository";
import { saveService, validateSaveFile } from "@/modules/save";
import { computeSaveChecksum } from "@/modules/save/save-validator";
import type { SaveFile } from "@/types/save";

/** 构造一份合法存档 JSON（含 1 个玩家回合） */
async function buildSaveJson(): Promise<{ json: string; worldId: string }> {
  const world = testWorld();
  await worldsRepository.put(world);
  const runtime = await GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
  await runtime.submit({ type: "rest", actorId: runtime.getPlayer()!.id, parameters: { hours: 1 } });
  const json = await saveService.exportSaveJson(world.id, runtime.timelineId);
  return { json, worldId: world.id };
}

/** 篡改存档并重算 checksum（确保后续失败来自新的校验步骤，而不是摘要不匹配） */
async function tampered(json: string, mutate: (save: SaveFile) => void): Promise<string> {
  const save = JSON.parse(json) as SaveFile;
  mutate(save);
  save.checksum = await computeSaveChecksum(save);
  return JSON.stringify(save);
}

describe("存档导入加固", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("P1-2：畸形事件载荷在导入前被拦截（不再等到 load() 崩溃）", async () => {
    const { json, worldId } = await buildSaveJson();
    const bad = await tampered(json, (save) => {
      const event = save.events.find((e) => e.type === "WORLD_TIME_ADVANCED")!;
      (event.payload as Record<string, unknown>).to = "不是数字";
    });

    const outcome = await validateSaveFile(bad);
    expect(outcome.validation.ok).toBe(false);
    expect(outcome.validation.errors.join("；")).toMatch(/载荷不合法/);

    const worldsBefore = (await worldsRepository.getAll()).length;
    await expect(saveService.importSaveFile(bad)).rejects.toThrow(/载荷不合法/);
    expect((await worldsRepository.getAll()).length).toBe(worldsBefore);
    expect((await timelinesRepository.byWorld(worldId)).length).toBe(1);
  });

  it("P1-2：写入中途失败 → 回滚本次写入并明确报错，不留下半完成存档", async () => {
    const { json, worldId } = await buildSaveJson();
    const worldsBefore = (await worldsRepository.getAll()).length;
    const timelinesBefore = (await timelinesRepository.byWorld(worldId)).length;
    const eventsBefore = await eventsRepository.count();

    // chunkSize=1：第 1 个事件批次写入成功，第 2 个批次失败 → 触发按清单回滚
    const realPutMany = eventsRepository.putMany.bind(eventsRepository);
    let calls = 0;
    const spy = vi.spyOn(eventsRepository, "putMany").mockImplementation(async (batch) => {
      calls += 1;
      if (calls >= 2) throw new Error("模拟磁盘写入失败");
      await realPutMany(batch);
    });
    try {
      await expect(saveService.importSaveFile(json, { chunkSize: 1 })).rejects.toThrow(/已回滚/);
    } finally {
      spy.mockRestore();
    }

    // 半完成写入被清理：世界 / 时间线 / 事件都回到导入前
    expect((await worldsRepository.getAll()).length).toBe(worldsBefore);
    expect((await timelinesRepository.byWorld(worldId)).length).toBe(timelinesBefore);
    expect(await eventsRepository.count()).toBe(eventsBefore);
    // 回滚后仍可正常导入
    const ok = await saveService.importSaveFile(json);
    expect(ok.worldId).not.toBe(worldId);
  });

  it("P2-12：插件数据键含冒号可安全导入，隔离不同插件的键", async () => {
    const { json } = await buildSaveJson();
    const input = await tampered(json, (save) => {
      save.pluginData = { "demo-plugin": { "evil:key": 1 }, "another-plugin": { "evil:key": 2 } };
    });
    const result = await saveService.importSaveFile(input);
    expect((await pluginDataRepository.get(pluginDataId(result.worldId, "demo-plugin", "evil:key")))?.value).toBe(1);
    expect((await pluginDataRepository.get(pluginDataId(result.worldId, "another-plugin", "evil:key")))?.value).toBe(2);
    expect(pluginDataId(result.worldId, "a", "b:c")).not.toBe(pluginDataId(result.worldId, "a:b", "c"));
  });

  it("P2-12：插件数据超限（单值过大 / 非法插件标识）被拒", async () => {
    const { json } = await buildSaveJson();
    const huge = await tampered(json, (save) => {
      save.pluginData = { "demo-plugin": { big: "x".repeat(70 * 1024) } };
    });
    await expect(saveService.importSaveFile(huge)).rejects.toThrow(/数据过大/);

    const badId = await tampered(json, (save) => {
      save.pluginData = { "../etc": { k: 1 } };
    });
    await expect(saveService.importSaveFile(badId)).rejects.toThrow(/非法的插件标识/);

    const notObject = await tampered(json, (save) => {
      save.pluginData = { "demo-plugin": 5 };
    });
    await expect(saveService.importSaveFile(notObject)).rejects.toThrow(/格式非法/);
  });

  it("导入收尾失败时恢复同名插件键的原值", async () => {
    const { json } = await buildSaveJson();
    const id = legacyPluginDataId("demo-plugin", "shared");
    await pluginDataRepository.put({
      id,
      pluginId: "demo-plugin",
      key: "shared",
      value: { source: "existing" },
      updatedAt: Date.now(),
    });
    const withCollision = await tampered(json, (save) => {
      save.pluginData = { "demo-plugin": { dataSchemaVersion: 1, values: { shared: { source: "imported" } } } };
    });

    const failure = vi.spyOn(saveSlotsRepository, "put").mockRejectedValue(new Error("模拟收尾失败"));
    try {
      await expect(saveService.importSaveFile(withCollision)).rejects.toThrow(/已回滚/);
    } finally {
      failure.mockRestore();
    }

    expect(await pluginDataRepository.get(id)).toMatchObject({
      value: { source: "existing" },
    });
  });
});
