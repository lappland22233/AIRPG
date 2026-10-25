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

  it("默认世界主线完成后仍可继续游玩，不自动触发终结", async () => {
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

    expect(runtime.getState().quests.get(mainQuest.id)!.status).toBe("completed");
    expect(runtime.getState().currentEndingId).toBeUndefined();

    await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: locationNamed(world, "旧灯塔").id },
    });
    expect(runtime.getState().currentEndingId).toBeUndefined();

    // 默认模板没有自动结束规则，玩家仍能在后续回合行动。
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    const events = await new EventStore(world.id, mainTimelineId(world.id)).loadAll();
    expect(events.filter((e) => e.type === "ENDING_TRIGGERED")).toHaveLength(0);

    // 重载后仍然没有被强制结束。
    const reloaded = await GameRuntime.load(world.id);
    expect(reloaded!.getState().currentEndingId).toBeUndefined();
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
