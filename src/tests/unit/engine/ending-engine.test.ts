/**
 * 结局触发：由世界规则集的 endingConditions 推导，可事件溯源重建，且不重复触发。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { EventStore } from "@/modules/engine/event-store";
import { findCoreEventType } from "@/modules/engine/event-catalog";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import { mainTimelineId } from "@/db/repositories/timelines-repository";
import type { WorldDefinition } from "@/types";

function locationNamed(world: WorldDefinition, name: string) {
  return world.locations.find((l) => l.name === name)!;
}

describe("结局触发", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("主线完成后回到灯塔触发「雾散天明」，只触发一次且可重建", async () => {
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
      type: "investigate",
      actorId: playerId,
      parameters: { questId: mainQuest.id, objectiveId: "find-missing", progress: 1 },
    });

    // 主线完成但人不在灯塔：结局未达成
    expect(runtime.getState().quests.get(mainQuest.id)!.status).toBe("completed");
    expect(runtime.getState().currentEndingId).toBeUndefined();

    await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: locationNamed(world, "旧灯塔").id },
    });
    expect(runtime.getState().currentEndingId).toBe("ending-dawn");

    // 继续行动不会重复触发
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    const events = await new EventStore(world.id, mainTimelineId(world.id)).loadAll();
    expect(events.filter((e) => e.type === "ENDING_TRIGGERED")).toHaveLength(1);

    // 刷新重载后由事件溯源恢复
    const reloaded = await GameRuntime.load(world.id);
    expect(reloaded!.getState().currentEndingId).toBe("ending-dawn");
  });

  it("条件为空的结局规则不会在开局自动触发", async () => {
    const world = buildGrayHarborWorld();
    world.ruleset.endingConditions = [{ endingId: "ending-fog", conditions: [] }];
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;

    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    expect(runtime.getState().currentEndingId).toBeUndefined();
  });

  it("结局事件登记为 S 级且不可逆（AI 不可提议）", () => {
    const def = findCoreEventType("ENDING_TRIGGERED");
    expect(def?.importance).toBe("S");
    expect(def?.irreversible).toBe(true);
    expect(def?.defaultTier).toBe("restricted");
  });
});
