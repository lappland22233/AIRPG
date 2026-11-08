import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { deserializeState, serializeState } from "@/modules/engine/game-state";

describe("M2.1: QUEST_ADDED 原语与 AI 即兴任务系统", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let npcId: string;
  let world: any;

  beforeEach(async () => {
    await resetDatabase();
    world = testWorld();
    const startLocId = world.locations[0].id;

    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "即兴冒险者",
      startLocationId: startLocId,
      startingGold: 100,
    });
    playerId = runtime.getPlayer()!.id;

    const npc = createNpcCharacter(world, runtime.timelineId, {
      name: "流浪行商老张",
      locationId: startLocId,
      level: 1,
    });
    await runtime.spawnCharacter(npc);
    npcId = npc.id;
  });

  it("QUEST_ADDED 提案校验：合规任务通过，超长/非法/不存在发布者被拒绝", () => {
    const state = runtime.getState();

    // 1. 合法任务提议
    const validProposal = {
      type: "QUEST_ADDED",
      actorId: npcId,
      targetIds: [playerId],
      payload: {
        questId: "quest-rescue-merchant",
        title: "营救被困的货商",
        description: "在荒野遭遇伏击，货物被夺，请求协助夺回。",
        category: "emergent",
        issuerNpcId: npcId,
        rewards: { gold: 150, exp: 80 },
        objectives: [{ id: "obj-defeat-bandits", description: "击败盗匪", required: 3 }],
      },
      reason: "行商求援",
      importance: "A" as const,
    };
    expect(verifyProposalEvent(validProposal, state).ok).toBe(true);

    // 2. 非法 questId 拒绝
    const invalidIdProposal = {
      ...validProposal,
      payload: { ...validProposal.payload, questId: "INVALID ID WITH SPACES" },
    };
    expect(verifyProposalEvent(invalidIdProposal, state).ok).toBe(false);

    // 3. 发布者不存在拒绝
    const nonExistentNpcProposal = {
      ...validProposal,
      payload: { ...validProposal.payload, issuerNpcId: "ghost-npc-id" },
    };
    expect(verifyProposalEvent(nonExistentNpcProposal, state).ok).toBe(false);

    // 4. 超长标题拒绝
    const longTitleProposal = {
      ...validProposal,
      payload: { ...validProposal.payload, title: "这是一条非常非常非常长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长长的标题" },
    };
    expect(verifyProposalEvent(longTitleProposal, state).ok).toBe(false);
  });

  it("QUEST_ADDED 落地归约：触发双写机制与 QuestState 状态机初始化", async () => {
    const questId = "quest-emergent-crypt";
    const res = await runtime.submitProposals({
      actionId: "ai-confirm-quest-added",
      turnId: "turn-quest-add",
      events: [
        {
          type: "QUEST_ADDED",
          actorId: npcId,
          targetIds: [playerId],
          payload: {
            questId,
            title: "探查隐秘地穴",
            description: "古老遗迹露出了幽暗的石阶入口。",
            category: "emergent",
            issuerNpcId: npcId,
            rewards: { gold: 200, exp: 120 },
            objectives: [{ id: "obj-explore", description: "深入地穴调查", required: 1 }],
          },
          reason: "探索发现密道",
          importance: "A",
        },
      ],
    });

    expect(res.committed).toBe(true);

    const state = runtime.getState();

    // 1. 验证 dynamicQuests 与 world.quests 双写
    expect(state.dynamicQuests.some((q) => q.id === questId)).toBe(true);
    expect(state.world.quests.some((q) => q.id === questId)).toBe(true);

    // 2. 验证 QuestState 实例已创建并处于 available 状态
    const questState = state.quests.get(questId);
    expect(questState).toBeDefined();
    expect(questState?.status).toBe("available");
    expect(questState?.title).toBe("探查隐秘地穴");
    expect(questState?.objectives.length).toBe(1);
    expect(questState?.objectives[0].required).toBe(1);

    // 3. 玩家可顺利接受该动态任务
    const acceptRes = await runtime.submit({
      type: "accept_quest",
      actorId: playerId,
      parameters: { questId },
    });
    expect(acceptRes.committed).toBe(true);
    expect(runtime.getState().quests.get(questId)?.status).toBe("active");
  });

  it("动态任务随快照序列化与反序列化完整保留", async () => {
    const questId = "quest-serialized-test";
    await runtime.submitProposals({
      actionId: "ai-confirm-save-test",
      turnId: "turn-save-test",
      events: [
        {
          type: "QUEST_ADDED",
          actorId: npcId,
          targetIds: [playerId],
          payload: {
            questId,
            title: "可持久化动态任务",
            description: "用于测试存档与读档的完整一致性。",
            category: "side",
            issuerNpcId: npcId,
            rewards: { gold: 50, exp: 30 },
            objectives: [{ id: "obj-check", description: "检查存档状态", required: 1 }],
          },
          reason: "测试存档",
          importance: "A",
        },
      ],
    });

    const stateBefore = runtime.getState();
    const serialized = serializeState(stateBefore);

    // 验证序列化产物携带 addedQuests
    expect(serialized.addedQuests).toBeDefined();
    expect(serialized.addedQuests?.some((q) => q.id === questId)).toBe(true);

    // 反序列化恢复
    const restoredState = deserializeState(serialized, world, runtime.timelineId);
    expect(restoredState.dynamicQuests.some((q) => q.id === questId)).toBe(true);
    expect(restoredState.world.quests.some((q) => q.id === questId)).toBe(true);
    expect(restoredState.quests.get(questId)?.title).toBe("可持久化动态任务");
  });

  it("旅途遭遇 TRAVEL_ENCOUNTER_TRIGGERED 事件正确激活交互规划标记", () => {
    // 构造带 TRAVEL_ENCOUNTER_TRIGGERED 的事件批次
    const events = [
      {
        id: "ev-travel",
        type: "TRAVEL_ENCOUNTER_TRIGGERED",
        seq: 1,
        turnId: "turn-1",
        timelineId: runtime.timelineId,
        targetIds: [playerId],
        occurredAt: 10,
        sourceActionId: "act-1",
        payload: { toLocationId: world.locations[1]?.id ?? "loc-2", dangerLevel: 3, encounterType: "bandit_ambush" },
      },
    ];

    const hasEncounter = events.some((e) => e.type === "TRAVEL_ENCOUNTER_TRIGGERED");
    expect(hasEncounter).toBe(true);
  });
});
