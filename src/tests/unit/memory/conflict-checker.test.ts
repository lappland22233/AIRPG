/**
 * 冲突检查器（P2-8 实化）：未到期定时事件不得被提前触发、未兑现承诺不得声称完成、
 * 知识注入必须有来源事件且目标存活；正常响应不产生冲突。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { checkConflicts } from "@/modules/memory/conflict-checker";
import { createEmptyState, type GameState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { AIStoryResponse } from "@/types";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
let state: GameState;
let playerId: string;
let npcId: string;

function response(overrides: Partial<Record<string, unknown>> = {}): AIStoryResponse {
  return {
    narration: "你环顾四周。",
    dialogue: [],
    proposedEvents: [],
    continuityNotes: [],
    ...overrides,
  } as unknown as AIStoryResponse;
}

describe("冲突检查器", () => {
  beforeEach(() => {
    world = testWorld();
    state = createEmptyState(world, "main");
    instantiateQuests(state);
    const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
    player.timelineId = state.timelineId;
    state.characters.set(player.id, player);
    playerId = player.id;
    const npc = createNpcCharacter(world, state.timelineId, { name: "见证者", locationId: world.locations[0].id });
    state.characters.set(npc.id, npc);
    npcId = npc.id;
  });

  it("正常响应：无冲突", () => {
    const report = checkConflicts(response(), state);
    expect(report.ok).toBe(true);
    expect(report.conflicts).toHaveLength(0);
  });

  it("未到期的定时事件被 AI 提前触发 → reject", () => {
    state.world.ruleset.time.scheduledEvents = [
      { id: "tide-rises", worldTimeTrigger: state.worldTime + 5000, eventType: "WORLD_TIME_ADVANCED", payload: {} },
    ];
    const report = checkConflicts(
      response({ proposedEvents: [{ type: "WORLD_TIME_ADVANCED", payload: { from: 0, to: 1, minutes: 1 }, reason: "AI 提前推进", importance: "B" }] }),
      state,
    );
    expect(report.ok).toBe(false);
    expect(report.conflicts[0].kind).toBe("time_not_allowed");
    expect(report.conflicts[0].action).toBe("reject");
  });

  it("已到期的定时事件不算冲突", () => {
    state.world.ruleset.time.scheduledEvents = [
      { id: "tide-rises", worldTimeTrigger: state.worldTime - 1, eventType: "WORLD_TIME_ADVANCED", payload: {} },
    ];
    const report = checkConflicts(
      response({ proposedEvents: [{ type: "WORLD_TIME_ADVANCED", payload: { from: 0, to: 1, minutes: 1 }, reason: "到期事件", importance: "B" }] }),
      state,
    );
    expect(report.ok).toBe(true);
  });

  it("未兑现承诺被声称完成 → revise；单纯提及不算冲突", () => {
    state.promises.push({ id: "p1", description: "替渔夫找回女儿", status: "pending" } as never);
    const mentioned = checkConflicts(response({ narration: "你想起「替渔夫找回女儿」这件事还悬着。" }), state);
    expect(mentioned.ok).toBe(true);

    const claimed = checkConflicts(response({ narration: "「替渔夫找回女儿」这件事已经完成了。" }), state);
    expect(claimed.ok).toBe(false);
    expect(claimed.conflicts[0].kind).toBe("promise_unfulfilled");
    expect(claimed.conflicts[0].action).toBe("revise");
  });

  it("知识注入缺少来源事件 → reject；目标已死亡 → reject；有来源则通过", () => {
    const missing = checkConflicts(
      response({ proposedEvents: [{ type: "NPC_LEARNED_FACT", payload: { npcId, factId: "secret" }, reason: "AI 注入", importance: "A" }] }),
      state,
    );
    expect(missing.ok).toBe(false);
    expect(missing.conflicts[0].kind).toBe("npc_knows_secret");

    const npc = state.characters.get(npcId)!;
    npc.alive = false;
    const dead = checkConflicts(
      response({
        proposedEvents: [
          { type: "NPC_LEARNED_FACT", payload: { npcId, factId: "secret", sourceEventId: "evt-1" }, reason: "AI 注入", importance: "A" },
        ],
      }),
      state,
    );
    expect(dead.conflicts.some((c) => c.kind === "character_dead")).toBe(true);

    npc.alive = true;
    const ok = checkConflicts(
      response({
        proposedEvents: [
          { type: "NPC_LEARNED_FACT", payload: { npcId, factId: "secret", sourceEventId: "evt-1" }, reason: "AI 注入", importance: "A" },
        ],
      }),
      state,
    );
    expect(ok.ok).toBe(true);
  });

  it("已死亡角色出现在对白/连续性声明 → reject", () => {
    const npc = state.characters.get(npcId)!;
    npc.alive = false;
    const report = checkConflicts(
      response({ dialogue: [{ characterId: npcId, text: "我还在。" }], continuityNotes: [{ subjectIds: [npcId], claim: "见证者开口" }] }),
      state,
    );
    expect(report.conflicts.some((c) => c.kind === "character_dead" && c.action === "reject")).toBe(true);
  });

  it("不可逆事件在规则禁止时 → reject", () => {
    state.world.ruleset.eventLegality.aiMayProposeIrreversibleEvents = false;
    const report = checkConflicts(
      response({
        proposedEvents: [{ type: "CHARACTER_DIED", actorId: playerId, payload: { characterId: npcId, cause: "AI" }, reason: "AI 杀人", importance: "S" }],
      }),
      state,
    );
    expect(report.conflicts.some((c) => c.kind === "irreversible_conflict")).toBe(true);
  });
});
