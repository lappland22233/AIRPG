import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { priceFor } from "@/modules/economy/pricing";

describe("M3.2: 临界点蝴蝶效应级联 (Tipping-Point Cascades)", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let factionAId: string;
  let merchantNpcId: string;
  let frontierLocId: string;
  let safeLocId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();

    frontierLocId = world.locations[0].id;
    safeLocId = world.locations[1].id;
    factionAId = world.factions[0].id;

    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "因果见证者",
      startLocationId: frontierLocId,
      startingGold: 1000,
    });
    playerId = runtime.getPlayer()!.id;

    // 在前沿阵地生成一名商人 NPC
    const merchant = createNpcCharacter(world, runtime.timelineId, {
      name: "边境杂货商",
      locationId: frontierLocId,
      level: 1,
    });
    await runtime.spawnCharacter(merchant);
    merchantNpcId = merchant.id;
  });

  it("势力敌意突破临界点 (<= -60) 时，自动级联派生 FACTION_WAR_DECLARED 与封城 LOCATION_STATE_CHANGED", async () => {
    // 初始关系为 0
    expect(runtime.getState().factionRelations[factionAId]).toBe(0);

    // 玩家执行一次恶性挑衅或破坏，导致该阵营声望暴跌 70 点，突破 -60 阈值
    const res = await runtime.submitProposals({
      actionId: "ai-prop-sabotage",
      turnId: "turn-sabotage",
      events: [
        {
          type: "FACTION_REPUTATION_CHANGED",
          actorId: playerId,
          payload: { factionId: factionAId, delta: -70 },
          reason: "破坏阵营重要设施",
          importance: "A",
        },
      ],
    });

    expect(res.committed).toBe(true);

    // 1. 验证派生事件流中包含了 FACTION_WAR_DECLARED
    const warEvent = res.events.find((e) => e.type === "FACTION_WAR_DECLARED");
    expect(warEvent).toBeDefined();
    expect(warEvent?.payload.factionAId).toBe(factionAId);

    // 2. 验证派生了 LOCATION_STATE_CHANGED，将战区置为 quarantined 并将物价倍率设置为 3
    const locStateEvent = res.events.find((e) => e.type === "LOCATION_STATE_CHANGED");
    expect(locStateEvent).toBeDefined();
    expect(locStateEvent?.payload.newState).toBe("quarantined");
    expect(locStateEvent?.payload.priceMultiplier).toBe(3);

    // 3. 验证权威状态更新
    const state = runtime.getState();
    expect(state.activeWars?.length).toBe(1);
    expect(state.activeWars![0].factionAId).toBe(factionAId);

    const frontierRt = state.locationRuntime.get(frontierLocId)!;
    expect(frontierRt.status).toBe("quarantined");
    expect(frontierRt.priceMultiplier).toBe(3);
  });

  it("战区封锁导致当地商铺交易物价暴涨 3 倍", async () => {
    const item = runtime.getState().world.items.find((i) => i.buyPrice && i.buyPrice > 0)!;

    // 封锁前基准价格
    const normalPrice = priceFor(runtime.getState(), playerId, merchantNpcId, item.id, 1, "buy");
    expect(normalPrice).toBeGreaterThan(0);

    // 触发阵营关系破裂与封城
    await runtime.submitProposals({
      actionId: "ai-prop-hostile",
      turnId: "turn-hostile",
      events: [
        {
          type: "FACTION_REPUTATION_CHANGED",
          actorId: playerId,
          payload: { factionId: factionAId, delta: -80 },
          reason: "严重敌对行动",
          importance: "A",
        },
      ],
    });

    // 封锁后价格
    const quarantinedPrice = priceFor(runtime.getState(), playerId, merchantNpcId, item.id, 1, "buy");
    expect(quarantinedPrice).toBe(normalPrice * 3);
  });

  it("阵营宣战后，战区内平民 NPC 触发逃难迁徙 (NPC_RELOCATED)", async () => {
    const refugee = createNpcCharacter(runtime.getState().world, runtime.timelineId, {
      name: "避难流民",
      locationId: frontierLocId,
      level: 1,
    });
    await runtime.spawnCharacter(refugee);

    const refugeeBefore = runtime.getState().characters.get(refugee.id)!;
    expect(refugeeBefore.locationId).toBe(frontierLocId);

    const res = await runtime.submitProposals({
      actionId: "ai-prop-war-trigger",
      turnId: "turn-war-trigger",
      events: [
        {
          type: "FACTION_REPUTATION_CHANGED",
          actorId: playerId,
          payload: { factionId: factionAId, delta: -65 },
          reason: "刺杀阵营特使",
          importance: "S",
        },
      ],
    });

    // 验证派生了 NPC_RELOCATED 事件
    const relocateEvent = res.events.find((e) => e.type === "NPC_RELOCATED");
    expect(relocateEvent).toBeDefined();
    expect(relocateEvent?.payload.characterId).toBe(refugee.id);
    expect(relocateEvent?.payload.fromLocationId).toBe(frontierLocId);

    // 验证 NPC 实际位置已成功迁移至安全区域
    const refugeeAfter = runtime.getState().characters.get(refugee.id)!;
    expect(refugeeAfter.locationId).not.toBe(frontierLocId);
  });
});
