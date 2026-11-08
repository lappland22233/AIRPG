import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { createNpcCharacter } from "@/modules/engine/character-factory";

describe("M1.4: 角色属性配点与 NPC 关系演化", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let npcId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    const startLocId = world.locations[0].id;

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "配点测试员",
      startLocationId: startLocId,
      startingGold: 100,
    });
    playerId = runtime.getPlayer()!.id;

    const npc = createNpcCharacter(world, runtime.timelineId, {
      name: "观察者NPC",
      locationId: startLocId,
      level: 1,
    });
    await runtime.spawnCharacter(npc);
    npcId = npc.id;
  });

  it("角色升级获得 3 点自由属性点，点数不足时分配被拒绝", async () => {
    const player = runtime.getState().characters.get(playerId)!;
    expect(player.unspentAttributePoints ?? 0).toBe(0);

    // 未升级前尝试分配 2 点力量，应抛出异常
    await expect(
      runtime.submit({
        type: "allocate_attribute_points",
        actorId: playerId,
        parameters: { allocations: { strength: 2 } },
      }),
    ).rejects.toThrow("可用属性点不足");

    // 模拟获得经验满足升级条件
    runtime.getState().characters.get(playerId)!.experience = 1000;

    // 提议升级到 2 级
    const levelRes = await runtime.submitProposals({
      actionId: "test-level-up",
      turnId: "test-turn-1",
      events: [
        {
          type: "LEVEL_UP",
          actorId: playerId,
          targetIds: [playerId],
          payload: { characterId: playerId, fromLevel: 1, toLevel: 2 },
          reason: "战斗积累达到升级门槛",
          importance: "A",
        },
      ],
    });
    expect(levelRes.committed).toBe(true);

    const updatedPlayer = runtime.getState().characters.get(playerId)!;
    expect(updatedPlayer.level).toBe(2);
    expect(updatedPlayer.unspentAttributePoints).toBe(3);
  });

  it("成功分配自由属性点，基础属性增加，派生属性实时重算", async () => {
    // 手动赋予玩家 3 点属性点用于精确验证
    const player = runtime.getState().characters.get(playerId)!;
    player.unspentAttributePoints = 3;
    const strBefore = player.baseAttributes["strength"] ?? 10;
    const maxHpBefore = player.maxHp;

    const allocRes = await runtime.submit({
      type: "allocate_attribute_points",
      actorId: playerId,
      parameters: { allocations: { strength: 2, constitution: 1 } },
    });

    expect(allocRes.committed).toBe(true);
    const allocEvent = allocRes.events.find((e) => e.type === "ATTRIBUTE_POINTS_ALLOCATED");
    expect(allocEvent).toBeDefined();
    expect(allocEvent?.payload.unspentRemaining).toBe(0);

    const updatedPlayer = runtime.getState().characters.get(playerId)!;
    expect(updatedPlayer.unspentAttributePoints).toBe(0);
    expect(updatedPlayer.baseAttributes["strength"]).toBe(strBefore + 2);
    // 体质提升后，最大生命值也应重算提高
    expect(updatedPlayer.maxHp).toBeGreaterThanOrEqual(maxHpBefore);
  });

  it("NPC_OPINION_SHIFTED 事件正确推进好感与信任维度", async () => {
    // 派发 NPC 关系变动
    const res = await runtime.submitProposals({
      actionId: "test-opinion-shift",
      turnId: "test-turn-2",
      events: [
        {
          type: "NPC_OPINION_SHIFTED",
          actorId: npcId,
          targetIds: [playerId],
          payload: {
            fromNpcId: npcId,
            toTargetId: playerId,
            delta: 15,
            reason: "共同战胜强敌",
          },
          reason: "战斗增进彼此信任",
          importance: "B",
        },
      ],
    });
    expect(res.committed).toBe(true);

    const updatedNpc = runtime.getState().characters.get(npcId)!;
    const rel = updatedNpc.relationships[playerId];
    expect(rel).toBeDefined();
    expect(rel.dimensions.trust).toBe(15);
    expect(rel.favorability).toBe(15);
  });
});
