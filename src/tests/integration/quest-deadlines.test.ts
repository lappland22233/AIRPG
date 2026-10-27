import { beforeEach, describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { createBranch } from "@/modules/save/timeline-manager";
import { exportSaveJson, importSaveFile } from "@/modules/save/save-service";
import { eventsRepository } from "@/db/repositories/events-repository";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

async function setup() {
  const world = testWorld();
  const definition = world.quests.find((quest) => quest.type === "main")!;
  definition.timeoutTurns = 2;
  const runtime = await startTemplateWorld(world);
  const playerId = runtime.getPlayer()!.id;
  const attempt = (intent = "观察周围，寻找线索") => runtime.submit({ type: "attempt", actorId: playerId, parameters: { intent } });
  const accept = () => runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: definition.id } });
  return { world, definition, runtime, playerId, attempt, accept };
}

describe("任务时限真实提交与恢复", () => {
  beforeEach(resetDatabase);

  it("接受前的探索不计入任务额度；额度用满后在下一有效探索行动前失败", async () => {
    const { definition, runtime, playerId, attempt, accept } = await setup();
    await attempt();
    await attempt();
    await accept();
    expect(runtime.getState().quests.get(definition.id)).toMatchObject({ acceptedAtTurn: 3, expiresAtTurn: 5 });
    await expect(runtime.submit({ type: "attempt", actorId: playerId, parameters: { intent: "" } })).rejects.toThrow();
    expect(runtime.getState().turnCount).toBe(3);
    await attempt();
    expect(runtime.getState().quests.get(definition.id)?.status).toBe("active");
    await attempt();
    expect(runtime.getState().quests.get(definition.id)?.status).toBe("active");
    await attempt();
    expect(runtime.getState().quests.get(definition.id)?.status).toBe("failed");
    expect(runtime.getState().quests.get(definition.id)?.history.filter((entry) => entry.to === "failed")).toHaveLength(1);
  });

  it("最后一次探索行动的 AI 后续进度仍能完成任务，不因时间推进抢先失败", async () => {
    const { definition, runtime, playerId, attempt, accept } = await setup();
    await accept();
    await attempt();
    const last = await attempt("找到失踪者的线索");
    expect(runtime.getState().turnCount).toBe(3);
    await runtime.submitProposals({
      actionId: "ai-prop-deadline-completion", turnId: last.events[0].turnId,
      events: [{
        type: "QUEST_OBJECTIVE_PROGRESS", actorId: playerId,
        payload: { questId: definition.id, objectiveId: "find-missing", current: 1 },
        reason: "最后一次行动找到线索", importance: "A",
      }],
    });
    expect(runtime.getState().turnCount).toBe(3);
    expect(runtime.getState().quests.get(definition.id)?.status).toBe("completed");
    await attempt();
    expect(runtime.getState().quests.get(definition.id)?.status).toBe("completed");
  });

  it("到期但待下一行动结算的状态经过快照、分支和导入仍保持同一期限", async () => {
    const { world, definition, runtime, attempt, accept } = await setup();
    await accept();
    await attempt();
    await attempt();
    const snapshot = await createSnapshot(runtime, "manual");
    expect(snapshot).not.toBeNull();
    const branch = await createBranch(world.id, runtime.timelineId, runtime.getState().lastEventSeq);
    const imported = await importSaveFile(await exportSaveJson(world.id, runtime.timelineId));
    const restored = await Promise.all([
      GameRuntime.load(world.id, runtime.timelineId),
      GameRuntime.load(world.id, branch.id),
      GameRuntime.load(imported.worldId, imported.timelineId),
    ]);
    for (const loaded of restored) {
      expect(loaded!.getState().quests.get(definition.id)).toMatchObject({ status: "active", acceptedAtTurn: 1, expiresAtTurn: 3 });
      await loaded!.submit({ type: "attempt", actorId: loaded!.getPlayer()!.id, parameters: { intent: "继续探索" } });
      expect(loaded!.getState().quests.get(definition.id)?.status).toBe("failed");
    }
  });

  it("旧接受事件无计时字段时从真实行动日志回补，反复加载不续期", async () => {
    const { world, definition, runtime, attempt, accept } = await setup();
    await attempt();
    await accept();
    const events = await eventsRepository.byTimeline(runtime.timelineId);
    for (const event of events.filter((entry) => entry.type === "QUEST_ACCEPTED")) {
      const { acceptedAtTurn: _accepted, expiresAtTurn: _expires, ...payload } = event.payload;
      await eventsRepository.put({ ...event, payload });
    }
    for (let reload = 0; reload < 2; reload++) {
      const loaded = await GameRuntime.load(world.id, runtime.timelineId);
      expect(loaded!.getState().quests.get(definition.id)).toMatchObject({ status: "active", acceptedAtTurn: 2, expiresAtTurn: 4 });
    }
  });

  it("旧状态头回合数膨胀时，加载和分支按完整事件链重算并保持原期限长度", async () => {
    const { world, definition, runtime, attempt, accept } = await setup();
    await attempt();
    await accept();
    const events = await eventsRepository.byTimeline(runtime.timelineId);
    const accepted = events.find((entry) => entry.type === "QUEST_ACCEPTED")!;
    await eventsRepository.put({ ...accepted, payload: { ...accepted.payload, acceptedAtTurn: 100, expiresAtTurn: 102 } });
    const head = (await gameStatesRepository.getHead(world.id, runtime.timelineId))!;
    await gameStatesRepository.putHead({ ...head, turnCount: 100 });
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(loaded.getState().turnCount).toBe(2);
    expect(loaded.getState().quests.get(definition.id)).toMatchObject({ acceptedAtTurn: 2, expiresAtTurn: 4 });
    const branch = await createBranch(world.id, runtime.timelineId, loaded.getState().lastEventSeq);
    const branchRuntime = (await GameRuntime.load(world.id, branch.id))!;
    expect(branchRuntime.getState().quests.get(definition.id)).toMatchObject({ acceptedAtTurn: 2, expiresAtTurn: 4 });
    await loaded.submit({ type: "attempt", actorId: loaded.getPlayer()!.id, parameters: { intent: "继续寻找" } });
    expect(loaded.getState().quests.get(definition.id)?.status).toBe("active");
  });

  it("任意来源标识的 AI 批次不会在重新加载和分支后被当作探索回合", async () => {
    const { world, runtime, playerId, accept } = await setup();
    await accept();
    await runtime.submitProposals({
      actionId: "custom-batch-id", turnId: "ai-followup", events: [{
        type: "CHARACTER_TALKED", actorId: playerId, payload: { characterId: playerId, topic: "询问" },
        reason: "AI 后续", importance: "C",
      }],
    });
    const branch = await createBranch(world.id, runtime.timelineId, runtime.getState().lastEventSeq);
    for (const timelineId of [runtime.timelineId, branch.id]) {
      expect((await GameRuntime.load(world.id, timelineId))!.getState().turnCount).toBe(1);
    }
  });

  it("仅可重复任务可重新接受，重接会清空进度并重新冻结期限", async () => {
    const world = testWorld();
    world.story = undefined;
    world.npcs = [];
    world.ruleset.endingConditions = [];
    const questId = "repeatable-deadline";
    const currency = world.currencies[0].id;
    world.quests = [{
      id: questId, title: "再度交谈", description: "", type: "side", repeatable: true, timeoutTurns: 2, prerequisites: [], stages: [],
      objectives: [{ objectiveId: "talk-once", description: "交谈一次", type: "talk", required: 1 }],
      successConditions: [{ kind: "questObjectivesCompleted", questId }], failureConditions: [], rewards: { currencies: { [currency]: 10 } },
      relatedCharacters: [], relatedLocations: [],
    }];
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const talk = (actionId: string) => runtime.submitProposals({
      actionId, turnId: actionId, events: [{ type: "CHARACTER_TALKED", actorId: playerId, payload: { characterId: playerId, topic: "进度" }, reason: "交谈", importance: "C" }],
    });
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId } });
    await talk("first-talk");
    expect(runtime.getState().quests.get(questId)?.status).toBe("completed");
    expect(runtime.getPlayer()!.currencies[currency]).toBe(10);
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId } });
    expect(runtime.getState().quests.get(questId)).toMatchObject({ status: "active", acceptedAtTurn: 2, expiresAtTurn: 4, repeatCount: 1 });
    expect(runtime.getState().quests.get(questId)!.objectives[0]).toMatchObject({ current: 0, completed: false });
    await talk("second-talk");
    expect(runtime.getPlayer()!.currencies[currency]).toBe(20);
    runtime.getState().world.quests[0].repeatable = false;
    await expect(runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId } })).rejects.toThrow(/不可重复/);
    const proposal = { type: "QUEST_ACCEPTED", actorId: playerId, payload: { questId }, reason: "重复接受", importance: "A" as const };
    expect(verifyProposalEvent(proposal, runtime.getState()).ok).toBe(false);
    await expect(runtime.submitProposals({ actionId: "ai-prop-no-repeat", turnId: "no-repeat", events: [proposal] })).rejects.toThrow(/不可重复/);
    expect(runtime.getPlayer()!.currencies[currency]).toBe(20);
  });
});
