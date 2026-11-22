import { describe, it, expect, beforeEach, vi } from "vitest";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { LocationDefinition } from "@/types";

describe("M1.1: POI 交互与路途遭遇引擎", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let startLocationId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = { ...testWorld(), id: "poi-encounter-fixture" };

    const startLoc = world.locations.find((l) => l.discoveredByDefault) ?? world.locations[0];
    startLocationId = startLoc.id;
    startLoc.dangerLevel = 0;

    const locWithPoi: LocationDefinition = {
      id: "loc_poi_chamber",
      name: "神秘藏宝室",
      description: "充满神秘符文的地下石室",
      type: "dungeon",
      dangerLevel: 3,
      discoveredByDefault: true,
      pointsOfInterest: [
        {
          id: "poi_ancient_chest",
          name: "古老宝箱",
          type: "chest",
          description: "布满尘埃与锁具的铜皮宝箱",
          actions: [
            {
              actionId: "unlock_chest",
              label: "开锁并搜刮",
              requiredAttribute: "agility",
              dc: 10,
              rewards: {
                gold: 50,
                experience: 120,
                items: [{ itemId: "item-potion", count: 2 }],
              },
            },
          ],
        },
      ],
    };
    world.locations.push(locWithPoi);
    world.connections.push({
      id: "conn_to_poi",
      fromId: startLocationId,
      toId: "loc_poi_chamber",
      travelMinutes: 10,
      bidirectional: true,
    });

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "探险者",
      startLocationId,
      startingGold: 100,
    });
    playerId = runtime.getPlayer()!.id;
  });

  it("玩家与 POI 成功交互获得奖励，且消耗型 POI 标记为 isDepleted", async () => {
    // 先将玩家移动至藏宝室
    const moveRes = await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: "loc_poi_chamber" },
    });
    expect(moveRes.committed).toBe(true);
    let state = runtime.getState();
    expect(state.characters.get(playerId)?.locationId).toBe("loc_poi_chamber");

    // 设置玩家敏捷确保检定成功
    const player = state.characters.get(playerId)!;
    player.finalAttributes = { ...player.finalAttributes, agility: 20 };
    const currencyId = state.world.currencies[0].id;
    const goldBefore = player.currencies[currencyId] ?? 0;
    const expBefore = player.experience;

    // 交互 POI
    const poiRes = await runtime.submit({
      type: "interact_poi",
      actorId: playerId,
      parameters: {
        poiId: "poi_ancient_chest",
        actionId: "unlock_chest",
      },
    });

    expect(poiRes.committed).toBe(true);
    const poiEvent = poiRes.events.find((e) => e.type === "POI_INTERACTED");
    expect(poiEvent).toBeDefined();
    expect(poiEvent?.payload.result).toBe("success");

    // 验证金币与经验增加
    state = runtime.getState();
    const updatedPlayer = state.characters.get(playerId)!;
    expect(updatedPlayer.currencies[currencyId]).toBe(goldBefore + 50);
    expect(updatedPlayer.experience).toBe(expBefore + 120);

    // 验证 POI 已标记消耗
    const chamber = state.world.locations.find((l) => l.id === "loc_poi_chamber")!;
    const chest = chamber.pointsOfInterest!.find((p) => p.id === "poi_ancient_chest")!;
    expect(chest.isDepleted).toBeUndefined();
    expect(state.locationRuntime.get(chamber.id)?.depletedPoiIds).toContain(chest.id);

    // 再次交互应当抛出异常被拒绝
    await expect(
      runtime.submit({
        type: "interact_poi",
        actorId: playerId,
        parameters: {
          poiId: "poi_ancient_chest",
          actionId: "unlock_chest",
        },
      }),
    ).rejects.toThrow("该兴趣点已被耗尽或已开启");
  });

  it("写入失败不会耗尽兴趣点，快照读档仍保留真正的消耗", async () => {
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: "loc_poi_chamber" } });
    runtime.getPlayer()!.finalAttributes.agility = 20;
    const interact = (game: GameRuntime) => game.submit({
      type: "interact_poi", actorId: playerId,
      parameters: { poiId: "poi_ancient_chest", actionId: "unlock_chest" },
    });
    const original = IDBObjectStore.prototype.add;
    const fail = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.name === "events" && value.type === "POI_INTERACTED") throw new Error("模拟写入失败");
      return original.call(this, value, key);
    });
    try {
      await expect(interact(runtime)).rejects.toThrow("模拟写入失败");
    } finally {
      fail.mockRestore();
    }
    expect(runtime.getState().locationRuntime.get("loc_poi_chamber")?.depletedPoiIds).toBeUndefined();
    expect((await interact(runtime)).committed).toBe(true);
    await createSnapshot(runtime, "manual");
    const restored = (await GameRuntime.load(runtime.worldId))!;
    await expect(interact(restored)).rejects.toThrow("该兴趣点已被耗尽");
  });

  it("当在具有危险度的连接移动时能派生 TRAVEL_ENCOUNTER_TRIGGERED 事件", async () => {
    let encounterTriggered = false;
    for (let i = 0; i < 10; i++) {
      const curLoc = runtime.getState().characters.get(playerId)?.locationId;
      const target = curLoc === "loc_poi_chamber" ? startLocationId : "loc_poi_chamber";
      const res = await runtime.submit({
        type: "move",
        actorId: playerId,
        parameters: { toLocationId: target },
      });
      if (res.events.some((e) => e.type === "TRAVEL_ENCOUNTER_TRIGGERED")) {
        encounterTriggered = true;
        break;
      }
    }
    expect(encounterTriggered).toBe(true);
  });
});
