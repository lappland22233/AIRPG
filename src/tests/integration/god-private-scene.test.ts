import { beforeEach, describe, expect, it } from "vitest";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { applyGodOperation } from "@/modules/god/god-director";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

describe("God 模式与私人场景", () => {
  beforeEach(resetDatabase);

  it("离开私人场景时，受邀 NPC 返回，房外队友不被传送，刷新后位置不变", async () => {
    const world = testWorld();
    world.godMode = { enabled: true, directives: "" };
    const runtime = await startTemplateWorld(world);
    const player = runtime.getPlayer()!;
    const origin = player.locationId;
    const invited = createNpcCharacter(world, runtime.timelineId, { name: "受邀者", locationId: origin });
    const companion = createNpcCharacter(world, runtime.timelineId, { name: "随从", locationId: origin });
    await runtime.spawnCharacter(invited);
    await runtime.spawnCharacter(companion);
    await runtime.submit({ type: "recruit_companion", actorId: player.id, parameters: { characterId: companion.id } });
    await runtime.submit({ type: "private_scene", actorId: player.id, targetIds: [invited.id], parameters: { name: "私人房间" } });
    const room = runtime.getPlayer()!.locationId;
    expect(runtime.getState().characters.get(companion.id)?.locationId).toBe(origin);
    await applyGodOperation(runtime, { kind: "move_character", characterId: player.id, locationId: origin });
    const verify = (loaded: GameRuntime) => {
      expect(loaded.getPlayer()?.locationId).toBe(origin);
      expect(loaded.getState().characters.get(invited.id)?.locationId).toBe(origin);
      expect(loaded.getState().characters.get(companion.id)?.locationId).toBe(origin);
      expect(loaded.getState().world.locations.find(location => location.id === room)?.privateScene).toBeUndefined();
    };
    verify(runtime);
    verify((await GameRuntime.load(world.id, runtime.timelineId))!);
  });
});
