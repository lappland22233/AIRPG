import { createPinia, setActivePinia } from "pinia";
import { beforeEach, expect, it } from "vitest";
import { useGameStore } from "@/app/stores/game";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { mainTimelineId, roleplayTimelineId } from "@/db/repositories/timelines-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { exportSaveJson, importSaveFile, saveService } from "@/modules/save";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";

beforeEach(async () => {
  await resetDatabase();
  setActivePinia(createPinia());
});

it("纯角色扮演的台词与场景独立存档，分支、回档和导入后可以续写", async () => {
  const world = testWorld();
  await worldsRepository.put(world);
  const game = useGameStore();
  const mainId = mainTimelineId(world.id);
  const roleplayId = roleplayTimelineId(world.id);

  await game.ensureGame(world.id, mainId);
  expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
  const mainState = game.getRuntime()!.serialize();

  await game.ensureGame(world.id, roleplayId);
  expect(game.isRoleplay).toBe(true);
  const roleplayState = game.getRuntime()!.serialize();
  const dock = world.locations[1];
  const move = `我走到${dock.name}，把信攥在手里。`;
  expect(await game.submitRoleplay(move)).toMatchObject({ ok: true, events: ["ROLEPLAY_TURN_RECORDED"] });
  const first = game.entries.at(-1)!;
  expect(first).toMatchObject({ playerMessage: move, locationId: dock.id });
  expect(await game.submitRoleplay("老盐，这里是哪里？\n我把信递过去。")).toMatchObject({ ok: true });
  expect(game.entries.at(-1)).toMatchObject({ locationId: dock.id, dialogue: [{ text: `这里是${dock.name}。` }] });
  expect(game.getRuntime()!.serialize()).toEqual({ ...roleplayState, lastEventSeq: roleplayState.lastEventSeq + 2 });
  await expect(game.getRuntime()!.submit({ type: "rest", actorId: game.player!.id })).rejects.toThrow(/角色扮演/);

  const branch = await saveService.branch(world.id, roleplayId, first.seq, { label: "码头分支" });
  expect(branch.mode).toBe("roleplay");
  await game.ensureGame(world.id, branch.id);
  expect(game.entries.filter((entry) => entry.playerMessage).map((entry) => entry.playerMessage)).toEqual([move]);
  expect((await game.submitRoleplay("我向老盐点头。")).ok).toBe(true);

  await saveService.rollback(world.id, roleplayId, first.seq);
  expect((await narrativeHistoryRepository.byTimeline(roleplayId)).at(-1)?.id).toBe(first.id);
  const imported = await importSaveFile(await exportSaveJson(world.id, roleplayId));
  expect(imported.timelineId).toBe(roleplayTimelineId(imported.worldId));
  await game.ensureGame(imported.worldId, imported.timelineId);
  expect(game.isRoleplay).toBe(true);
  expect(game.entries.at(-1)).toMatchObject({ playerMessage: move, locationId: dock.id });
  expect((await game.submitRoleplay("我等着老盐开口。")).ok).toBe(true);

  await game.ensureGame(world.id, mainId);
  expect(game.isRoleplay).toBe(false);
  expect(game.getRuntime()!.serialize()).toEqual({
    ...mainState,
    locations: mainState.locations.map((location) => ({ ...location, id: expect.any(String) })),
  });
  expect(game.entries.some((entry) => entry.playerMessage === move)).toBe(false);
});

it("其他页面先续写时刷新场景，保留原输入供重试", async () => {
  const world = testWorld();
  await worldsRepository.put(world);
  const game = useGameStore();
  const timeline = roleplayTimelineId(world.id);
  await game.ensureGame(world.id, timeline);
  const otherTab = (await GameRuntime.load(world.id, timeline))!;
  await otherTab.submitRoleplay({
    turnId: "other-tab-turn",
    playerMessage: "我推开酒馆的窗。",
    narration: "风吹动了窗边的灯焰。",
    dialogue: [],
  });

  const draft = "我把窗闩扣好。";
  expect(await game.submitRoleplay(draft)).toMatchObject({ ok: false });
  expect(game.entries.at(-1)?.playerMessage).toBe("我推开酒馆的窗。");
  expect(await game.submitRoleplay(draft)).toMatchObject({ ok: true });
  expect((await narrativeHistoryRepository.byTimeline(timeline)).filter((entry) => entry.playerMessage === draft)).toHaveLength(1);
});
