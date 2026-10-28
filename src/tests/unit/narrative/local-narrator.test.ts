import { describe, expect, it } from "vitest";
import { narrateLocally, buildNarrativeEntry } from "@/modules/narrative/local-narrator";
import { createEmptyState } from "@/modules/engine/game-state";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent } from "@/types";

function event(type: string, payload: Record<string, unknown>, seq: number, actorId?: string): GameEvent {
  return {
    id: `e${seq}`,
    timelineId: "main",
    turnId: "t",
    seq,
    type,
    actorId,
    targetIds: [],
    payload,
    occurredAt: seq,
    sourceActionId: "a",
    rulesetVersion: 1,
    importance: "B",
  };
}

function makeState() {
  const world = testWorld();
  const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "旅者", startLocationId: world.locations[0].id });
  player.timelineId = "main";
  state.characters.set(player.id, player);
  return { world, state, player };
}

describe("本地叙事生成器", () => {
  it("移动事件生成包含目标地点的叙述", () => {
    const { world, state, player } = makeState();
    const dest = world.locations[1].id;
    const narration = narrateLocally(
      [event("PLAYER_MOVED", { fromLocationId: world.locations[0].id, toLocationId: dest }, 2, player.id)],
      state,
    );
    expect(narration.narration).toContain(world.locations[1].name);
    expect(narration.sceneTitle).toBe(world.locations[1].name);
  });

  it("对话事件产生对话条目", () => {
    const { state, player } = makeState();
    const npcId = "npc-1";
    const narration = narrateLocally([event("CHARACTER_TALKED", { characterId: npcId, topic: "失踪的渔民" }, 3, player.id)], state);
    expect(narration.dialogue.length).toBe(1);
    expect(narration.dialogue[0].text).toContain("失踪的渔民");
  });

  it("离线回答当前地点的问题时使用实际世界地点，不编造结果", () => {
    const { world, state, player } = makeState();
    world.locations[0].name = "星港议事厅";
    const npc = createNpcCharacter(world, state.timelineId, { name: "访客", locationId: player.locationId });
    state.characters.set(npc.id, npc);
    const line = narrateLocally([event("CHARACTER_TALKED", { characterId: npc.id, message: "这里是什么地方？" }, 3, player.id)], state).dialogue[0].text;
    expect(line).toContain("星港议事厅");
    const generic = narrateLocally([event("CHARACTER_TALKED", { characterId: npc.id, topic: "通行证" }, 4, player.id)], state).dialogue[0].text;
    expect(generic).toContain("通行证");
    expect(generic).not.toContain("码头");
  });

  it("无事件时回退到默认叙述；buildNarrativeEntry 带 seq 与事件引用", () => {
    const { state, player } = makeState();
    expect(narrateLocally([], state).narration).toBeTruthy();
    const entry = buildNarrativeEntry("w", "main", "turn-1", [event("GOLD_CHANGED", { currencyId: "gold", delta: -10 }, 5, player.id)], state);
    expect(entry.seq).toBe(5);
    expect(entry.eventIds).toEqual(["e5"]);
    expect(entry.narration).toContain("10");
  });

  it("待领取战利品从对手移出时不叙述为玩家花钱", () => {
    const { world, state } = makeState();
    const npc = createNpcCharacter(world, state.timelineId, { name: "对手", locationId: world.locations[0].id });
    state.characters.set(npc.id, npc);
    const narration = narrateLocally([
      event("GOLD_CHANGED", { currencyId: world.currencies[0].id, delta: -5 }, 1, npc.id),
      event("LOOT_DROPPED", {}, 2, npc.id),
    ], state).narration;
    expect(narration).toContain("对手失去了 5");
    expect(narration).toContain("等待领取");
    expect(narration).not.toContain("你花费");
  });
});
