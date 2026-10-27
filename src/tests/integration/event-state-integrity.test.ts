import { beforeEach, describe, expect, it, vi } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { EventStore } from "@/modules/engine/event-store";
import { countInInventory } from "@/modules/engine/inventory-engine";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { createBranch } from "@/modules/save/timeline-manager";
import { exportSaveJson, importSaveFile } from "@/modules/save/save-service";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { checksumOf } from "@/db/checksum";

describe("提交状态与不可变事件日志的引用完整性", () => {
  beforeEach(resetDatabase);

  it("技能状态来源指向实际提交事件，重载后状态及引用完全一致", async () => {
    const world = testWorld();
    world.skills.push({ id: "reference-buff", name: "专注", description: "", type: "active", target: "self", maxLevel: 1,
      effects: [{ kind: "addStatus", effectId: "focus", durationTurns: 3 }] });
    world.initialSkills = [{ skillId: "reference-buff", level: 1 }];
    const runtime = await startTemplateWorld(world);
    const actorId = runtime.getPlayer()!.id;
    const result = await runtime.submit({ type: "use_skill", actorId, parameters: { skillId: "reference-buff" } });
    const committedStatus = result.events.find((event) => event.type === "STATUS_EFFECT_ADDED")!;
    expect(committedStatus).toBeDefined();
    const logs = await new EventStore(world.id, runtime.timelineId).loadAll();
    const sourceId = runtime.getPlayer()!.statusEffects.find((effect) => effect.effectId === "focus")!.sourceEventId;
    expect(sourceId).toBe(committedStatus.id);
    expect(logs.find((event) => event.id === sourceId)).toEqual(committedStatus);

    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    expect(reloaded!.getPlayer()).toEqual(runtime.getPlayer());
  });

  it("任务历史与派生奖励物品只引用真实日志事件，重放保持原始ID", async () => {
    const world = testWorld();
    const potion = world.items.find((item) => item.consumable)!;
    const reward = world.items.find((item) => item.maxStack === 1)!;
    const questId = "traceable-quest";
    const objective = { objectiveId: "collect-one", description: "取得一瓶药水", type: "collect" as const, targetId: potion.id, required: 1 };
    world.story = undefined;
    world.ruleset.endingConditions = [];
    world.quests = [{ id: questId, title: "可追溯奖励", description: "", type: "side", repeatable: false, prerequisites: [],
      stages: [{ stageIndex: 0, title: "备药", description: "", objectives: [objective] }], objectives: [objective],
      successConditions: [{ kind: "questObjectivesCompleted", questId }], failureConditions: [], rewards: { items: [{ itemId: reward.id, quantity: 1 }] },
      relatedCharacters: [], relatedLocations: [] }];
    const runtime = await startTemplateWorld(world);
    const actorId = runtime.getPlayer()!.id;
    await runtime.submit({ type: "accept_quest", actorId, parameters: { questId } });
    const result = await runtime.submit({ type: "grant_item", actorId, parameters: { itemId: potion.id, quantity: 1 } });
    expect(result.events.some((event) => event.type === "QUEST_COMPLETED")).toBe(true);
    const logs = await new EventStore(world.id, runtime.timelineId).loadAll();
    const byId = new Map(logs.map((event) => [event.id, event]));
    const quest = runtime.getState().quests.get(questId)!;
    expect(quest.status).toBe("completed");
    expect(quest.history.length).toBeGreaterThanOrEqual(2);
    for (const entry of quest.history) {
      expect(byId.get(entry.eventId)?.payload.questId).toBe(questId);
    }
    const instances = [...runtime.getState().itemInstances.values()];
    expect(instances.some((instance) => instance.itemId === reward.id)).toBe(true);
    for (const instance of instances) {
      expect(byId.get(instance.sourceEventId)?.type).toBe("ITEM_ACQUIRED");
      expect(byId.get(instance.sourceEventId)?.payload.instanceId).toBe(instance.id);
      for (const entry of instance.history) expect(byId.has(entry.eventId)).toBe(true);
    }

    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    expect(reloaded!.getState().quests.get(questId)).toEqual(quest);
    expect([...reloaded!.getState().itemInstances.values()]).toEqual(instances);
    expect(reloaded!.getPlayer()!.inventory).toEqual(runtime.getPlayer()!.inventory);
  });

  it("逐条剔除失败AI提议时，其已发生的局部扣物品不能泄漏到合法奖励", async () => {
    const world = testWorld();
    world.story = undefined;
    world.quests = [];
    world.ruleset.endingConditions = [];
    const runtime = await startTemplateWorld(world);
    const actorId = runtime.getPlayer()!.id;
    const item = world.items.find((definition) => definition.maxStack === 1)!;
    const currencyId = world.currencies[0].id;
    await runtime.submit({ type: "grant_item", actorId, parameters: { itemId: item.id, quantity: 1 } });
    const inventoryBefore = structuredClone(runtime.getPlayer()!.inventory);
    const instancesBefore = structuredClone([...runtime.getState().itemInstances.values()]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof runtime.submitProposals>>;
    try {
      result = await runtime.submitProposals({ actionId: "partial-remove-with-reward", turnId: "ai-turn", events: [
        { type: "ITEM_REMOVED", actorId, payload: { itemId: item.id, quantity: 2 }, reason: "请求超过现存数量", importance: "A" },
        { type: "GOLD_CHANGED", actorId, payload: { currencyId, delta: 7 }, reason: "合法奖励", importance: "B" },
      ] });
    } finally { warn.mockRestore(); }
    expect(result.committed).toBe(true);
    expect(result.events.map((event) => event.type)).toContain("GOLD_CHANGED");
    expect(result.events.map((event) => event.type)).not.toContain("ITEM_REMOVED");
    expect(result.stateDiff.droppedProposals).toEqual([{ type: "ITEM_REMOVED", reason: expect.stringMatching(/数量不足/) }]);
    expect(runtime.getPlayer()!.currencies[currencyId]).toBe(7);
    expect(countInInventory(runtime.getPlayer()!, item.id)).toBe(1);
    expect(runtime.getPlayer()!.inventory).toEqual(inventoryBefore);
    expect([...runtime.getState().itemInstances.values()]).toEqual(instancesBefore);
    const logged = await new EventStore(world.id, runtime.timelineId).findByActionId("partial-remove-with-reward");
    expect(logged.map((event) => event.type)).not.toContain("ITEM_REMOVED");
    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    expect(reloaded!.getPlayer()).toEqual(runtime.getPlayer());
    expect([...reloaded!.getState().itemInstances.values()]).toEqual(instancesBefore);
  });

  it("导入快照与分支复制后，状态来源与事件引用属于新时间线", async () => {
    const world = testWorld();
    world.story = undefined;
    world.intro = undefined;
    world.quests = [];
    world.ruleset.endingConditions = [];
    world.skills.push({ id: "persist-buff", name: "专注", description: "", type: "active", target: "self", maxLevel: 1,
      effects: [{ kind: "addStatus", effectId: "focus", durationTurns: 3 }] });
    world.initialSkills = [{ skillId: "persist-buff", level: 1 }];
    const runtime = await startTemplateWorld(world);
    const actorId = runtime.getPlayer()!.id;
    const item = world.items.find((definition) => definition.maxStack === 1)!;
    await runtime.submit({ type: "grant_item", actorId, parameters: { itemId: item.id, quantity: 1 } });
    await runtime.submit({ type: "use_skill", actorId, parameters: { skillId: "persist-buff" } });
    const original = (await createSnapshot(runtime, "manual"))!;
    const branch = await createBranch(world.id, runtime.timelineId, runtime.getState().lastEventSeq);
    const imported = await importSaveFile(await exportSaveJson(world.id, runtime.timelineId));
    for (const [worldId, timelineId] of [[world.id, branch.id], [imported.worldId, imported.timelineId]]) {
      const loaded = (await GameRuntime.load(worldId, timelineId))!;
      const logs = await new EventStore(worldId, timelineId).loadAll();
      const ids = new Set(logs.map((entry) => entry.id));
      expect(loaded.getPlayer()).toMatchObject({ worldId, timelineId });
      expect(ids.has(loaded.getPlayer()!.statusEffects.find((effect) => effect.effectId === "focus")!.sourceEventId)).toBe(true);
      const instance = [...loaded.getState().itemInstances.values()].find((entry) => entry.itemId === item.id)!;
      expect(instance).toMatchObject({ worldId, timelineId });
      expect(ids.has(instance.sourceEventId)).toBe(true);
      expect(instance.history.every((entry) => ids.has(entry.eventId))).toBe(true);
    }
    const importedSnapshots = await snapshotsRepository.byTimeline(imported.timelineId);
    expect(importedSnapshots).toHaveLength(1);
    expect(await checksumOf(importedSnapshots[0].state)).toBe(importedSnapshots[0].checksum);
    expect((await snapshotsRepository.get(original.id))?.checksum).toBe(original.checksum);
  });
});
