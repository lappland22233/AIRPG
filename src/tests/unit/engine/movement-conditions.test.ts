/**
 * 移动前置条件：进入条件与通行条件必须真正拦路（修复此前的空转校验）。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { buildNeonAbyssWorld } from "@/modules/world/templates/neon-abyss";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { WorldDefinition } from "@/types";

function locationNamed(world: WorldDefinition, name: string) {
  return world.locations.find((l) => l.name === name)!;
}

describe("移动前置条件拦截", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("通行条件未满足时被拒绝且状态不变（沉船湾需要退潮）", async () => {
    const world = buildGrayHarborWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const forest = locationNamed(world, "雾霭森林");
    const cove = locationNamed(world, "沉船湾");

    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: forest.id } });

    // 非退潮窗口（潮汐周期 720 分钟内前 180 分钟为退潮）
    runtime.getState().worldTime = 300;
    const timeBefore = runtime.getWorldTime();
    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: cove.id } }),
    ).rejects.toThrow(/通行条件未满足/);
    expect(runtime.getPlayer()!.locationId).toBe(forest.id);
    expect(runtime.getWorldTime()).toBe(timeBefore);

    // 退潮窗口内放行
    runtime.getState().worldTime = 0;
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: cove.id } });
    expect(runtime.getPlayer()!.locationId).toBe(cove.id);
  });

  it("进入条件未满足时被拒绝，满足后放行", async () => {
    const world = buildGrayHarborWorld();
    const mainQuest = world.quests.find((q) => q.type === "main")!;
    const lighthouse = locationNamed(world, "旧灯塔");
    const dock = locationNamed(world, "港口码头");
    lighthouse.enterConditions = [{ kind: "questStatus", questId: mainQuest.id, status: "completed" }];

    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;

    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: dock.id } });
    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: lighthouse.id } }),
    ).rejects.toThrow(/进入条件未满足/);
    expect(runtime.getPlayer()!.locationId).toBe(dock.id);

    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: mainQuest.id } });
    await runtime.submit({
      type: "investigate",
      actorId: playerId,
      parameters: { questId: mainQuest.id, objectiveId: "find-missing", progress: 1 },
    });
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: lighthouse.id } });
    expect(runtime.getPlayer()!.locationId).toBe(lighthouse.id);
  });

  it("霓虹深渊：企业塔需要持有饰品（伪装面具）", async () => {
    const world = buildNeonAbyssWorld();
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const tower = locationNamed(world, "企业塔");
    const mask = world.items.find((i) => i.name === "伪装面具")!;

    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: tower.id } }),
    ).rejects.toThrow(/通行条件未满足/);

    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: mask.id, quantity: 1 } });
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: tower.id } });
    expect(runtime.getPlayer()!.locationId).toBe(tower.id);
  });
});
