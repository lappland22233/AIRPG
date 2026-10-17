/**
 * 世界 NPC 名册：开局生成、事件溯源可重建、交谈目标可完成。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { buildNeonAbyssWorld } from "@/modules/world/templates/neon-abyss";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { WorldDefinition } from "@/types";

function npcsOf(runtime: GameRuntime) {
  return [...runtime.getState().characters.values()].filter((c) => c.kind === "npc");
}

function locationNamed(world: WorldDefinition, name: string) {
  return world.locations.find((l) => l.name === name)!;
}

describe("世界 NPC 名册", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("灰鸦港：开局按名册生成 3 名 NPC，位置与名册一致", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const npcs = npcsOf(runtime);

    expect(npcs.map((n) => n.name).sort()).toEqual(["账房先生·霍恩", "老盐", "雾祷者·伊兰"].sort());
    const clergy = npcs.find((n) => n.name === "雾祷者·伊兰")!;
    expect(clergy.locationId).toBe(locationNamed(world, "旧灯塔").id);
    expect(clergy.id).toBe(world.npcs?.find((n) => n.name === "雾祷者·伊兰")?.id);
  });

  it("霓虹深渊：名册同样生效", async () => {
    const world = buildNeonAbyssWorld();
    const runtime = await startTemplateWorld(world);
    expect(npcsOf(runtime).map((n) => n.name).sort()).toEqual(["摊主·阿岚", "联络人·零"].sort());
  });

  it("刷新重载后 NPC 由事件溯源重建，不会丢失", async () => {
    const world = buildGrayHarborWorld();
    await startTemplateWorld(world);
    const reloaded = await GameRuntime.load(world.id);

    expect(reloaded).not.toBeNull();
    expect(npcsOf(reloaded!).map((n) => n.name).sort()).toEqual(["账房先生·霍恩", "老盐", "雾祷者·伊兰"].sort());
  });

  it("与教团成员交谈可完成阶段 1 目标并推进阶段", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const mainQuest = world.quests.find((q) => q.type === "main")!;

    await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: locationNamed(world, "港口码头").id },
    });
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: mainQuest.id } });
    await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: locationNamed(world, "旧灯塔").id },
    });

    const clergy = npcsOf(runtime).find((n) => n.name === "雾祷者·伊兰")!;
    await runtime.submit({ type: "talk", actorId: playerId, targetIds: [clergy.id], parameters: {} });

    const quest = runtime.getState().quests.get(mainQuest.id)!;
    const talkObjective = quest.objectives.find((o) => o.objectiveId === "meet-clergy")!;
    expect(talkObjective.completed).toBe(true);
    expect(quest.stage).toBe(2);
  });

  it("没有名册的世界仍可开局（向后兼容）", async () => {
    const world = buildGrayHarborWorld();
    delete world.npcs;
    const runtime = await startTemplateWorld(world);
    expect(npcsOf(runtime)).toHaveLength(0);
  });
});
