import { beforeEach, describe, expect, it } from "vitest";
import { applyGodOperation } from "@/modules/god/god-director";
import { exportNormalSave } from "@/modules/god/god-export";
import { importSaveFile } from "@/modules/save/save-service";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

describe("God 模式导演操作", () => {
  beforeEach(async () => { await resetDatabase(); });

  it("新增地点、角色与物品并设置关系，刷新和普通存档导入后保留", async () => {
    const world = testWorld();
    world.godMode = { enabled: true, directives: "" };
    const runtime = await startTemplateWorld(world);
    const playerId = runtime.getPlayer()!.id;
    const turnCount = runtime.getState().turnCount;
    const location = await applyGodOperation(runtime, { kind: "add_location", name: "新星港", description: "一座新发现的港口。" });
    const npc = await applyGodOperation(runtime, { kind: "add_npc", name: "守门人", description: "港口的守门人。" });
    const item = await applyGodOperation(runtime, { kind: "add_item", name: "星之钥", description: "一把古老钥匙。" });
    await applyGodOperation(runtime, { kind: "set_relationship", subjectId: npc.entityId!, targetId: playerId, dimension: "trust", value: 100 });
    expect(runtime.getState().turnCount).toBe(turnCount);
    const verify = (loaded: GameRuntime) => {
      expect(loaded.getState().world.locations.some(l => l.id === location.entityId)).toBe(true);
      expect(loaded.getState().world.items.some(i => i.id === item.entityId)).toBe(true);
      expect(loaded.getState().characters.get(npc.entityId!)?.relationships[playerId]?.dimensions.trust).toBe(100);
    };
    verify((await GameRuntime.load(world.id, runtime.timelineId))!);
    const normal = await exportNormalSave(world.id, runtime.timelineId);
    expect(normal.world.godMode?.enabled).toBe(false);
    const imported = await importSaveFile(normal);
    const restored = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    verify(restored);
    expect(restored.getState().world.godMode?.enabled).toBe(false);
  });

  it("只允许开启 God 模式并拒绝无效的输入", async () => {
    const world = testWorld();
    const runtime = await startTemplateWorld(world);
    await expect(applyGodOperation(runtime, { kind: "add_item", name: "钥匙", description: "一把钥匙" })).rejects.toThrow(/God/);
    await resetDatabase();
    world.godMode = { enabled: true, directives: "" };
    const enabled = await startTemplateWorld(world);
    const seq = enabled.getState().lastEventSeq;
    await expect(applyGodOperation(enabled, { kind: "add_location", name: "", description: "空名称" })).rejects.toThrow();
    await expect(applyGodOperation(enabled, { kind: "set_relationship", subjectId: "missing", targetId: enabled.getPlayer()!.id, dimension: "trust", value: 100 })).rejects.toThrow();
    expect(enabled.getState().lastEventSeq).toBe(seq);
  });

  it("设定角色位置、生命、货币和背包，复活角色后可重载及导入普通存档", async () => {
    const world = testWorld();
    world.godMode = { enabled: true, directives: "" };
    const runtime = await startTemplateWorld(world);
    const player = runtime.getPlayer()!;
    const npc = await applyGodOperation(runtime, { kind: "add_npc", name: "领航员", description: "一位旅人" });
    const id = npc.entityId!;
    const destination = world.locations.find(location => location.id !== player.locationId)!;
    const potion = world.items.find(item => item.maxStack > 1)!;
    const currency = world.currencies[0];
    await applyGodOperation(runtime, { kind: "move_character", characterId: id, locationId: destination.id });
    await applyGodOperation(runtime, { kind: "set_health", characterId: id, value: 0 });
    expect(runtime.getState().characters.get(id)?.alive).toBe(false);
    await applyGodOperation(runtime, { kind: "set_health", characterId: id, value: 10 });
    await applyGodOperation(runtime, { kind: "set_currency", characterId: id, currencyId: currency.id, value: 5000 });
    await applyGodOperation(runtime, { kind: "set_inventory", characterId: id, itemId: potion.id, quantity: 13 });
    const check = (loaded: GameRuntime) => {
      const character = loaded.getState().characters.get(id)!;
      expect(character.locationId).toBe(destination.id);
      expect(character.alive).toBe(true);
      expect(character.hp).toBe(10);
      expect(character.currencies[currency.id]).toBe(5000);
      expect(character.inventory.filter(slot => slot.itemId === potion.id).reduce((sum, slot) => sum + slot.quantity, 0)).toBe(13);
    };
    check((await GameRuntime.load(world.id, runtime.timelineId))!);
    const imported = await importSaveFile(await exportNormalSave(world.id, runtime.timelineId));
    check((await GameRuntime.load(imported.worldId, imported.timelineId))!);
    const before = runtime.getState().lastEventSeq;
    await expect(applyGodOperation(runtime, { kind: "set_health", characterId: id, value: -1 })).rejects.toThrow();
    expect(runtime.getState().lastEventSeq).toBe(before);
  });

  it("设定任务目标与强制完成会正确结算奖励且不能重复发放", async () => {
    const world = testWorld();
    world.godMode = { enabled: true, directives: "" };
    const runtime = await startTemplateWorld(world);
    const player = runtime.getPlayer()!;
    const quest = [...runtime.getState().quests.values()].find(item => item.status === "available" && item.objectives.length > 0)!;
    await runtime.submit({ type: "accept_quest", actorId: player.id, parameters: { questId: quest.id } });
    const before = runtime.getPlayer()!.experience;
    await applyGodOperation(runtime, { kind: "finish_quest", questId: quest.id, outcome: "completed" });
    expect(runtime.getState().quests.get(quest.id)?.status).toBe("completed");
    expect(runtime.getPlayer()!.experience).toBeGreaterThanOrEqual(before);
    const after = runtime.getPlayer()!.experience;
    await expect(applyGodOperation(runtime, { kind: "finish_quest", questId: quest.id, outcome: "completed" })).rejects.toThrow();
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(loaded.getState().quests.get(quest.id)?.status).toBe("completed");
    expect(loaded.getPlayer()!.experience).toBe(after);
  });

  it("状态型目标不静默覆盖玩家设定的未完成进度", async () => {
    const world = testWorld();
    world.godMode = { enabled: true, directives: "" };
    const questDef = world.quests.find(quest => quest.objectives.some(objective => objective.type === "collect"))!;
    const objective = questDef.objectives.find(item => item.type === "collect")!;
    const potion = world.items.find(item => item.maxStack > 1)!;
    objective.targetId = potion.id;
    objective.required = 3;
    const runtime = await startTemplateWorld(world);
    const player = runtime.getPlayer()!;
    await runtime.submit({ type: "accept_quest", actorId: player.id, parameters: { questId: questDef.id } });
    const seq = runtime.getState().lastEventSeq;
    await expect(applyGodOperation(runtime, { kind: "set_quest_objective", questId: questDef.id, objectiveId: objective.objectiveId, value: 1 })).rejects.toThrow(/背包/);
    expect(runtime.getState().lastEventSeq).toBe(seq);
    await applyGodOperation(runtime, { kind: "set_inventory", characterId: player.id, itemId: potion.id, quantity: 1 });
    expect(runtime.getState().quests.get(questDef.id)?.objectives.find(item => item.objectiveId === objective.objectiveId)?.current).toBe(1);
    await applyGodOperation(runtime, { kind: "set_quest_objective", questId: questDef.id, objectiveId: objective.objectiveId, value: 3 });
    expect(runtime.getState().quests.get(questDef.id)?.objectives.find(item => item.objectiveId === objective.objectiveId)?.completed).toBe(true);

    const main = world.quests.find(quest => quest.type === "main")!;
    await runtime.submit({ type: "accept_quest", actorId: player.id, parameters: { questId: main.id } });
    const reach = main.stages.flatMap(stage => stage.objectives).find(item => item.type === "reach")!;
    await applyGodOperation(runtime, { kind: "move_character", characterId: player.id, locationId: reach.targetId! });
    await expect(applyGodOperation(runtime, { kind: "set_quest_objective", questId: main.id, objectiveId: reach.objectiveId, value: 0 })).rejects.toThrow(/地点/);
  });
});
