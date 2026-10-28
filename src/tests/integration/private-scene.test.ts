import { beforeEach, describe, expect, it } from "vitest";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { sanitizeActionChoices } from "@/modules/ai/output-validator";
import { exportSaveJson, importSaveFile, saveService } from "@/modules/save";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let player: string;
let origin: string;
let invited: string;
let ally: string;
let outsider: string;

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
  runtime = await startTemplateWorld(world);
  player = runtime.getPlayer()!.id;
  origin = runtime.getPlayer()!.locationId;
  const spawn = async (name: string) => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name, locationId: origin });
    await runtime.spawnCharacter(npc);
    return npc.id;
  };
  invited = await spawn("同行者");
  ally = await spawn("队友");
  outsider = await spawn("旁人");
  await runtime.submit({ type: "recruit_companion", actorId: player, parameters: { characterId: ally } });
});

async function enter(name = "隔壁房间") {
  await runtime.submit({ type: "private_scene", actorId: player, targetIds: [invited], parameters: { name } });
  return runtime.getPlayer()!.locationId;
}

function locationOf(id: string) { return runtime.getState().characters.get(id)!.locationId; }

describe("私人场景", () => {
  it("只移动受邀者；阻止队友召唤和 AI 绕过，离开后开放", async () => {
    const room = await enter();
    expect(locationOf(invited)).toBe(room);
    expect(locationOf(ally)).toBe(origin);
    expect(locationOf(outsider)).toBe(origin);
    await expect(runtime.submit({ type: "summon_companion", actorId: player, parameters: { characterId: ally } })).rejects.toThrow(/私人场景/);
    const state = runtime.getState();
    const moveNpc = verifyProposalEvent({ type: "NPC_MOVED", actorId: outsider, payload: { characterId: outsider, fromLocationId: origin, toLocationId: room }, reason: "闯入", importance: "B" }, state);
    const summon = verifyProposalEvent({ type: "COMPANION_SUMMONED", actorId: player, payload: { characterId: ally, minutes: 1 }, reason: "召唤", importance: "B" }, state);
    const implicitMove = verifyProposalEvent({ type: "PLAYER_MOVED", actorId: player, payload: { fromLocationId: room, toLocationId: origin, travelMinutes: 1 }, reason: "离开", importance: "B" }, state);
    expect(moveNpc.ok).toBe(false);
    expect(summon.ok).toBe(false);
    expect(implicitMove.ok).toBe(false);
    await runtime.submit({ type: "move", actorId: player, parameters: { toLocationId: origin } });
    expect(locationOf(invited)).toBe(origin);
    expect(locationOf(ally)).toBe(origin);
    expect(runtime.getState().world.locations.find((l) => l.id === room)?.privateScene).toBeUndefined();
    expect(verifyProposalEvent({ type: "NPC_MOVED", actorId: outsider, payload: { characterId: outsider, fromLocationId: origin, toLocationId: room }, reason: "进入", importance: "B" }, runtime.getState()).ok).toBe(true);
  });

  it("进入新房间时关闭原房间隐私，返回后不会重新隔离", async () => {
    const first = await enter("外间");
    const second = await enter("内间");
    expect(runtime.getState().world.locations.find((l) => l.id === first)?.privateScene).toBeUndefined();
    expect(runtime.getState().world.locations.find((l) => l.id === second)?.privateScene).toBeDefined();
    await runtime.submit({ type: "move", actorId: player, parameters: { toLocationId: first } });
    expect(runtime.getPlayer()!.locationId).toBe(first);
    expect(runtime.getState().world.locations.find((l) => l.id === first)?.privateScene).toBeUndefined();
    expect(runtime.getState().world.locations.find((l) => l.id === second)?.privateScene).toBeUndefined();
  });

  it("快照、刷新及存档导入保持隔离与参与者", async () => {
    const room = await enter();
    await saveService.createManualSnapshot(world.id, runtime.timelineId);
    const reload = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(reload.getPlayer()!.locationId).toBe(room);
    expect(reload.getState().characters.get(invited)?.locationId).toBe(room);
    expect(reload.getState().characters.get(ally)?.locationId).toBe(origin);
    expect(reload.getState().world.locations.find((l) => l.id === room)?.privateScene?.participantIds).toEqual([player, invited]);
    const imported = await importSaveFile(await exportSaveJson(world.id, runtime.timelineId));
    const restored = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    expect(restored.getPlayer()!.locationId).toBe(room);
    expect(restored.getState().characters.get(invited)?.locationId).toBe(room);
    expect(restored.getState().characters.get(ally)?.locationId).toBe(origin);
    expect(restored.getState().world.locations.find((l) => l.id === room)?.privateScene?.participantIds).toEqual([player, invited]);
  });

  it("AI 建议只能使用在场人物和有效房间名", async () => {
    const choice = (targetId: string, name: string) => ({ id: "room", text: "一起前往", action: { type: "private_scene", actorId: player, targetIds: [targetId], parameters: { name } } });
    expect(sanitizeActionChoices([choice(invited, "隔壁")], runtime.getState())).toHaveLength(1);
    await enter();
    expect(sanitizeActionChoices([choice(outsider, "隔壁"), choice(invited, "   ")], runtime.getState())).toHaveLength(0);
  });
});
