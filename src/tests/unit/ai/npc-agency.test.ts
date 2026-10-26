import { describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { gateNpcAgencyProposals } from "@/modules/ai/npc-agency";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { ProposedEvent, WorldDefinition } from "@/types";
import type { ValidatedProposal } from "@/modules/ai/output-validator";

async function gameState() {
  await resetDatabase();
  const world: WorldDefinition = testWorld();
  const runtime = await GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
  const state = runtime.getState();
  const player = [...state.characters.values()].find((character) => character.kind === "player")!;
  const npc = [...state.characters.values()].find((character) => character.kind === "npc")!;
  npc.locationId = player.locationId;
  return { state, player, npc };
}

function proposal(type: string, actorId: string, payload: Record<string, unknown>): ProposedEvent {
  return { type, actorId, targetIds: [], payload, reason: "test", importance: "B" };
}

describe("NPC 自主行动权限", () => {
  it("保留通用校验器标为 allowed=false 的合法 confirm 提议", async () => {
    const { state, npc } = await gameState();
    const event = proposal("QUEST_COMPLETED", npc.id, { questId: "q-main" });
    const result = gateNpcAgencyProposals({
      response: { narration: "", proposedEvents: [] },
      proposedEvents: [],
      decisions: [{ event, index: 0, decision: { tier: "confirm", allowed: false, reason: "需要玩家确认" } }],
      rejected: [{ event, index: 0, reason: "需要玩家确认" }],
    }, state);

    expect(result.proposedEvents).toEqual([]);
    expect(result.decisions).toHaveLength(1);
    expect(result.decisions[0].decision.tier).toBe("confirm");
    expect(result.decisions[0].decision.allowed).toBe(false);
    expect(result.rejected).toEqual([]);
  });

  it("只自动结算附近存活 NPC 的低影响行为，重要变化转待确认，危险或越权行为拒绝", async () => {
    const { state, player, npc } = await gameState();
    const events = [
      proposal("CHARACTER_TALKED", npc.id, { characterId: npc.id, topic: "天气", message: "海风转冷" }),
      proposal("QUEST_COMPLETED", npc.id, { questId: "q-main" }),
      proposal("DAMAGE_APPLIED", npc.id, { targetId: player.id, amount: 2 }),
      proposal("CHARACTER_TALKED", player.id, { characterId: npc.id, topic: "天气", message: "玩家假扮 NPC" }),
    ];
    const validated: ValidatedProposal = {
      response: { narration: "", proposedEvents: [], },
      proposedEvents: [events[0]],
      decisions: events.map((event, index) => ({
        event,
        index,
        decision: { tier: "conditional", allowed: true, reason: "原始规则允许" },
      })),
      rejected: [],
    };

    const result = gateNpcAgencyProposals(validated, state, 3);
    expect(result.proposedEvents.map((event) => event.type)).toEqual(["CHARACTER_TALKED"]);
    expect(result.decisions.filter((item) => item.decision.tier === "confirm").map((item) => item.event.type)).toEqual(["QUEST_COMPLETED"]);
    expect(result.decisions.some((item) => item.event.type === "DAMAGE_APPLIED")).toBe(false);
    expect(result.rejected).toHaveLength(2);
  });

  it("限制单回合数量，并剔除不在玩家地点的 NPC", async () => {
    const { state, npc } = await gameState();
    const anotherNpc = [...state.characters.values()].find((character) => character.kind === "npc" && character.id !== npc.id)!;
    anotherNpc.locationId = "far-away";
    const events = [
      proposal("CHARACTER_TALKED", npc.id, { characterId: npc.id }),
      proposal("CHARACTER_TALKED", anotherNpc.id, { characterId: anotherNpc.id }),
      proposal("NPC_MOVED", npc.id, { characterId: npc.id, fromLocationId: npc.locationId, toLocationId: npc.locationId }),
      proposal("CHARACTER_TALKED", npc.id, { characterId: npc.id }),
    ];
    const validated: ValidatedProposal = {
      response: { narration: "", proposedEvents: [] },
      proposedEvents: [],
      decisions: events.map((event, index) => ({ event, index, decision: { tier: "auto", allowed: true, reason: "ok" } })),
      rejected: [],
    };

    const result = gateNpcAgencyProposals(validated, state, 2);
    expect(result.proposedEvents).toHaveLength(2);
    expect(result.rejected.map((item) => item.reason)).toEqual([
      "自主行动只能由当前地点存活的 NPC 发起",
      "超过本回合 NPC 自主行动上限",
    ]);
  });
});
