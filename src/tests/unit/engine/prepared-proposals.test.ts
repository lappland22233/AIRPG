import { beforeEach, describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import type { ProposedEvent } from "@/types";
beforeEach(resetDatabase);
async function fixture() {
  const world = testWorld(); await worldsRepository.put(world);
  const runtime = await GameRuntime.startNewGame(world, { name: "测试", startLocationId: world.locations[0].id });
  const events: ProposedEvent[] = [{ type: "ITEM_ACQUIRED", actorId: runtime.getPlayer()!.id,
    payload: { itemId: world.items[0].id, quantity: 1, instanceId: "prepared-instance", source: "gift" }, reason: "gift", importance: "B" }];
  return { runtime, world, events, input: { actionId: "ai-prop-turn", turnId: "turn", events } };
}
describe("prepared proposal commit", () => {
  it("does not mutate authoritative state until commit and preserves exact event IDs", async () => {
    const { runtime, input } = await fixture(); const seq = runtime.getState().lastEventSeq;
    const prepared = runtime.prepareProposals(input);
    expect(runtime.getState().lastEventSeq).toBe(seq);
    expect(runtime.getState().itemInstances.has("prepared-instance")).toBe(false);
    expect(prepared.state.itemInstances.has("prepared-instance")).toBe(true);
    const committed = await runtime.submitProposals({ ...input, expectedSeq: seq, preparedId: prepared.id });
    expect(committed.events).toEqual(prepared.events);
    expect(runtime.getState().itemInstances.get("prepared-instance")?.sourceEventId).toBe(committed.events.find(e => e.type === "ITEM_ACQUIRED")!.id);
    const duplicate = await runtime.submitProposals({ ...input, expectedSeq: seq, preparedId: prepared.id });
    expect(duplicate.duplicate).toBe(true);
  });
  it("rejects stale drafts after another action and never writes their instances", async () => {
    const { runtime, input } = await fixture(); const prepared = runtime.prepareProposals(input);
    await runtime.submit({ type: "rest", actorId: runtime.getPlayer()!.id, parameters: { hours: 1 } });
    await expect(runtime.submitProposals({ ...input, preparedId: prepared.id, expectedSeq: prepared.baseSeq })).rejects.toThrow("过期");
    expect(runtime.getState().itemInstances.has("prepared-instance")).toBe(false);
  });
  it("rejects altered or discarded prepared batches", async () => {
    const { runtime, input } = await fixture(); const prepared = runtime.prepareProposals(input);
    await expect(runtime.submitProposals({ ...input, events: [{ ...input.events[0], payload: { ...input.events[0].payload, quantity: 99 } }], preparedId: prepared.id })).rejects.toThrow("不一致");
    runtime.discardPreparedProposals(prepared.id);
    await expect(runtime.submitProposals({ ...input, preparedId: prepared.id })).rejects.toThrow("不存在");
  });
});
