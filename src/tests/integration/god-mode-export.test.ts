import { describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { pluginDataRepository, pluginDataId } from "@/db/repositories/plugin-data-repository";
import { exportNormalSave, exportStoryPrompt } from "@/modules/god/god-export";
import { applyGodOperation } from "@/modules/god/god-director";
import { importSaveFile, validateSaveFile } from "@/modules/save";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";

it("导出普通存档保留设定与游戏进度，原游戏仍处于 God 模式", async () => {
  await resetDatabase();
  const world = testWorld();
  world.godMode = { enabled: true, directives: "城主是我的盟友" };
  await worldsRepository.put(world);
  const runtime = await GameRuntime.startNewGame(world, { name: "旅者", startLocationId: world.locations[0].id });
  await runtime.submit({ type: "rest", actorId: runtime.getPlayer()!.id, parameters: { hours: 1 } });
  const save = await exportNormalSave(world.id, runtime.timelineId);
  expect(save.world.godMode).toEqual({ enabled: false, directives: "城主是我的盟友" });
  expect(save.gameState.turnCount).toBe(1);
  expect((await validateSaveFile(save)).validation.ok).toBe(true);
  const imported = await importSaveFile(JSON.stringify(save));
  const restored = await GameRuntime.load(imported.worldId, imported.timelineId);
  expect(restored?.getState().turnCount).toBe(1);
  expect(restored?.getState().world.godMode).toEqual({ enabled: false, directives: "城主是我的盟友" });
  expect((await worldsRepository.get(world.id))?.godMode?.enabled).toBe(true);
  const prompt = await exportStoryPrompt(world.id, runtime.timelineId);
  expect(prompt).toContain("城主是我的盟友");
  expect(prompt).toContain("当前游戏状态");
  expect(prompt).not.toContain('"enabled": true');
});

it("提示词按时间线顺序包含最近 20 条剧情", async () => {
  await resetDatabase();
  const world = testWorld();
  world.godMode = { enabled: true, directives: "" };
  await worldsRepository.put(world);
  const runtime = await GameRuntime.startNewGame(world, { name: "旅者", startLocationId: world.locations[0].id });
  for (let i = 1; i <= 25; i++) {
    await narrativeHistoryRepository.put({ id: `history-${String(100 - i).padStart(3, "0")}`, worldId: world.id, timelineId: runtime.timelineId,
      turnId: `turn-${i}`, seq: i, narration: `剧情-${i}`, dialogue: [], eventIds: [], createdAt: i });
  }
  const prompt = await exportStoryPrompt(world.id, runtime.timelineId);
  const recent = JSON.parse(prompt.split("【近期剧情】\n\n")[1]) as Array<{ seq: number }>;
  expect(recent.map((entry) => entry.seq)).toEqual(Array.from({ length: 20 }, (_, i) => i + 6));
});

it("提示词保留动态世界和当前时间线的长期历史，不依赖插件数据", async () => {
  await resetDatabase();
  const world = testWorld();
  world.godMode = { enabled: true, directives: "海洋会发光" };
  await worldsRepository.put(world);
  const runtime = await GameRuntime.startNewGame(world, { name: "旅者", startLocationId: world.locations[0].id });
  await applyGodOperation(runtime, { kind: "add_location", name: "星光港", description: "港水会发光" });
  const timelineId = runtime.timelineId;
  const memory = {
    id: "memory-active", worldId: world.id, timelineId, category: "story", subjectIds: [], relatedEntityIds: [],
    content: "守门人承诺护航", sourceEventIds: [], confidence: 0.7, importance: 0.8, importanceLevel: "A" as const,
    factKind: "belief" as const, createdAt: 1, validFrom: 0, status: "active" as const, tags: [],
    embedding: [0.1234567, 0.9876543], embeddingModelName: "private-vector-model",
  };
  await memoriesRepository.put(memory);
  await memoriesRepository.put({ ...memory, id: "memory-disputed", content: "传说中的失落灯塔", status: "disputed" });
  await memoriesRepository.put({ ...memory, id: "memory-superseded", content: "已被取代的说法", status: "superseded" });
  await memoriesRepository.put({ ...memory, id: "memory-other", timelineId: `${world.id}:other`, content: "其他时间线秘密" });
  const summary = { id: "summary-current", worldId: world.id, timelineId, fromSeq: 1, toSeq: runtime.getState().lastEventSeq,
    turnRange: ["start", "end"] as [string, string], content: "旅行者曾帮助守门人", keyFacts: [], createdAt: 1, sourceEventIds: [] };
  await summariesRepository.put(summary);
  await summariesRepository.put({ ...summary, id: "summary-future", toSeq: summary.toSeq + 1, content: "未来摘要" });
  await pluginDataRepository.put({ id: pluginDataId(world.id, "example", "oversize"), pluginId: "example", worldId: world.id,
    key: "oversize", value: "x".repeat(70 * 1024), updatedAt: Date.now() });
  const prompt = await exportStoryPrompt(world.id, timelineId);
  expect(prompt).toContain("星光港");
  expect(prompt).toContain("守门人承诺护航");
  expect(prompt).toContain('"factKind": "belief"');
  expect(prompt).toContain("传说中的失落灯塔");
  expect(prompt).toContain('"status": "disputed"');
  expect(prompt).toContain("旅行者曾帮助守门人");
  expect(prompt).not.toContain("已被取代的说法");
  expect(prompt).not.toContain("其他时间线秘密");
  expect(prompt).not.toContain("未来摘要");
  expect(prompt).not.toContain("private-vector-model");
  expect(prompt).not.toContain("0.1234567");
  expect(prompt).not.toContain("oversize");
  await expect(exportStoryPrompt("other-world", timelineId)).rejects.toThrow(/时间线/);
});
