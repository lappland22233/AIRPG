import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { advanceWorldDays, resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { UNACCEPTED_QUEST_EXPIRATION_MINUTES } from "@/modules/engine/world-ticking-engine";

describe("M3.3: 零 Token 消耗的场外区域确定性自律演化 (Deterministic World Ticking)", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let locAId: string;
  let locBId: string;
  let locCId: string;
  let patrolNpcId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    locAId = world.locations[0].id;
    locBId = world.locations[1].id;
    locCId = world.locations[2]?.id ?? locAId;

    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "观测者",
      startLocationId: locAId,
    });
    playerId = runtime.getPlayer()!.id;

    // 创建一名巡逻守卫 NPC，配置三地点巡逻航线
    const patrolNpc = createNpcCharacter(world, runtime.timelineId, {
      name: "巡逻队长",
      locationId: locAId,
      level: 1,
    });
    patrolNpc.patrolRoute = [locAId, locBId, locCId];
    await runtime.spawnCharacter(patrolNpc);
    patrolNpcId = patrolNpc.id;
  });

  it("当世界时间推进跨越 6 小时 (360分钟) 节拍点时，巡逻 NPC 自动沿线位移 (NPC_MOVED)", async () => {
    expect(runtime.getState().characters.get(patrolNpcId)?.locationId).toBe(locAId);

    // 休息 6 小时（360 分钟），跨越第一个演化周期
    const res1 = await runtime.submit({
      type: "rest",
      actorId: playerId,
      parameters: { hours: 6 },
    });

    // 验证派生了 NPC_MOVED 事件将巡逻队长移动至 locBId
    const moveEvent1 = res1.events.find(
      (e) => e.type === "NPC_MOVED" && e.payload.characterId === patrolNpcId,
    );
    expect(moveEvent1).toBeDefined();
    expect(moveEvent1?.payload.toLocationId).toBe(locBId);
    expect(runtime.getState().characters.get(patrolNpcId)?.locationId).toBe(locBId);

    // 再休息 6 小时，巡逻队长继续巡逻至 locCId
    const res2 = await runtime.submit({
      type: "rest",
      actorId: playerId,
      parameters: { hours: 6 },
    });

    const moveEvent2 = res2.events.find(
      (e) => e.type === "NPC_MOVED" && e.payload.characterId === patrolNpcId,
    );
    expect(moveEvent2).toBeDefined();
    expect(moveEvent2?.payload.toLocationId).toBe(locCId);
    expect(runtime.getState().characters.get(patrolNpcId)?.locationId).toBe(locCId);
  });

  it("队伍中的随从即便配置了 patrolRoute 也绝不脱队自动位移", async () => {
    // 将巡逻队长加入玩家队伍
    await runtime.submitProposals({
      actionId: "ai-prop-recruit",
      turnId: "turn-recruit",
      events: [
        {
          type: "COMPANION_RECRUITED",
          actorId: playerId,
          targetIds: [patrolNpcId],
          payload: { characterId: patrolNpcId },
          reason: "招募同行",
          importance: "A",
        },
      ],
    });
    expect(runtime.getState().party).toContain(patrolNpcId);

    // 休息 12 小时
    const res = await runtime.submit({
      type: "rest",
      actorId: playerId,
      parameters: { hours: 12 },
    });

    // 队伍成员绝不产生自动巡逻位移
    const moveEvent = res.events.find(
      (e) => e.type === "NPC_MOVED" && e.payload.characterId === patrolNpcId,
    );
    expect(moveEvent).toBeUndefined();
    expect(runtime.getState().characters.get(patrolNpcId)?.locationId).toBe(locAId);
  });

  it("未接取的即兴动态委托在发布超过 5 天后自然超时作废 (QUEST_FAILED)", async () => {
    const questId = "quest-bounty-outlaws";
    // 发布一条动态悬赏
    await runtime.submitProposals({
      actionId: "ai-confirm-bounty",
      turnId: "turn-bounty",
      events: [
        {
          type: "QUEST_ADDED",
          actorId: playerId,
          payload: {
            questId,
            title: "清剿通缉盗贼",
            description: "城郊有一伙流寇流窜作案，急需清剿。",
            category: "bounty",
          },
          reason: "告示板悬赏",
          importance: "A",
        },
      ],
    });

    const questBefore = runtime.getState().quests.get(questId);
    expect(questBefore?.status).toBe("available");

    // 推进 6 天世界时间（超过 5 天 / 7200 分钟阈值）
    const events = await advanceWorldDays(runtime, 6);

    // 验证派生了 QUEST_FAILED 超时作废事件
    const expiredEvent = events.find(
      (e) => e.type === "QUEST_FAILED" && e.payload.questId === questId,
    );
    expect(expiredEvent).toBeDefined();

    // 验证任务状态更新为 failed
    const questAfter = runtime.getState().quests.get(questId);
    expect(questAfter?.status).toBe("failed");
  });
});
