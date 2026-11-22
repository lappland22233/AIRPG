import { AgentBudget } from "@/modules/ai/agent-runtime";
import { agentConfig } from "@/tests/helpers/agent-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorldTools, previewAgentEvents } from "@/modules/ai/agent-tools";
import { materializeAgentIds } from "@/modules/ai/ai-service";
import { agentQueryCache, agentPrefixCache } from "@/modules/ai/agent-cache";
import { runtimePrefix } from "@/modules/ai/agent-prompts";
import { createEmptyState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { memoryService } from "@/modules/memory/memory-service";
import { eventsRepository } from "@/db/repositories/events-repository";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { MemoryRecord, GameEvent } from "@/types";
function fixture() {
  const world = testWorld(); const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "旅者", startLocationId: world.locations[0].id });
  state.characters.set(player.id, player); state.lastEventSeq = 5;
  const npc = createNpcCharacter(world, "main", { id: "npc", name: "同名", locationId: player.locationId });
  state.characters.set(npc.id, npc);
  const other = createNpcCharacter(world, "main", { id: "other", name: "同名", locationId: player.locationId }); state.characters.set(other.id, other);
  return { world, state, player, npc, other };
}
const memory = (worldId: string): MemoryRecord => ({ id: "secret", worldId, timelineId: "main", category: "fact", subjectIds: ["npc"], relatedEntityIds: [], content: "秘密在井底", sourceEventIds: ["source"], confidence: 1, importance: 1, importanceLevel: "S", factKind: "certain", createdAt: 1, status: "active", tags: [], validFrom: 1 });
beforeEach(async () => { await resetDatabase(); agentQueryCache.clear(); agentPrefixCache.clear(); memoryService.index.clear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
describe("world query tools", () => {
  it("keeps homonyms as separate candidates and distinguishes definitions from instances", async () => {
    const { state, world, player } = fixture();
    state.itemInstances.set("instance-1", { id: "instance-1", worldId: world.id, timelineId: "main", itemId: world.items[0].id, ownerId: player.id, quantity: 1, acquiredAt: 1, sourceEventId: "source", history: [] });
    const tools = createWorldTools({ state, role: "interaction" });
    const candidates = await tools.execute("search_entities", { kind: "character", query: "同名" });
    expect(JSON.stringify(candidates)).toContain('"total":2');
    const instance = await tools.execute("read_entity", { kind: "instance", id: "instance-1" });
    expect(JSON.stringify(instance)).toContain(world.items[0].id);
    expect(JSON.stringify(await tools.execute("read_entity", { kind: "item", id: "instance-1" }))).toContain("not_found_or_not_visible");
  });
  it("rejects ambiguous name references instead of selecting the first matching NPC", () => {
    const { state, player } = fixture();
    const preview = previewAgentEvents({ narration: "", proposedEvents: [{ type: "FAVORABILITY_CHANGED", payload: {
      subjectId: "同名", targetId: player.id, delta: 1, reason: "回应" }, reason: "回应", importance: "B" }] }, state);
    expect(preview.validated.proposedEvents).toHaveLength(0);
    expect(preview.validated.rejected).toHaveLength(1);
  });
  it("isolates NPC knowledge from other NPCs and from other timelines", async () => {
    const { state, world, npc, other } = fixture();
    npc.knowledge.push({ factId: "secret", sourceEventId: "source", knowledgeKind: "certain", learnedAt: 1 });
    memoryService.index.add(memory(world.id));
    const tools = createWorldTools({ state, role: "dialogue", characterIds: [npc.id, other.id] });
    expect(JSON.stringify(await tools.execute("read_memories", { ids: ["secret"], characterId: npc.id }))).toContain("秘密在井底");
    expect(JSON.stringify(await tools.execute("read_memories", { ids: ["secret"], characterId: other.id }))).not.toContain("秘密在井底");
    expect(JSON.stringify(await tools.execute("read_memories", { ids: ["secret"] }))).toContain("character_required");
    const otherTimeline = createWorldTools({ state: { ...state, timelineId: "other" }, role: "interaction" });
    expect(JSON.stringify(await otherTimeline.execute("read_memories", { ids: ["secret"] }))).not.toContain("秘密在井底");
    const anotherNpc = await tools.execute("read_entity", { kind: "character", id: npc.id, characterId: other.id });
    expect(JSON.stringify(anotherNpc)).not.toContain("knowledge");
  });
  it("精读和关键词检索使用相同的回档起点时序边界", async () => {
    const { state, world } = fixture();
    state.lastEventSeq = 0;
    state.worldTime = 100;
    memoryService.index.add({ ...memory(world.id), sourceSeq: 1 });
    const tools = createWorldTools({ state, role: "interaction" });
    expect(await tools.execute("read_memories", { ids: ["secret"] })).toMatchObject({
      data: [{ error: "not_found_or_not_visible" }],
    });
    expect(await tools.execute("search_memories", { query: "秘密" })).toMatchObject({ data: { items: [] } });
  });

  it("requires an explicit character in multi-NPC tool schemas and hides undiscovered routes", async () => {
    const { state, player, npc, other } = fixture();
    state.world.locations.push({ ...state.world.locations[0], id: "hidden-place", name: "未发现的地点", discoveredByDefault: false });
    state.world.connections.push({ id: "hidden-route", fromId: player.locationId, toId: "hidden-place", travelMinutes: 5, bidirectional: true });
    const multi = createWorldTools({ state, role: "dialogue", characterIds: [npc.id, other.id] });
    const schema = multi.definitions.find(d => d.function.name === "read_world")!.function.parameters;
    expect(schema.required).toContain("characterId");
    expect(await multi.execute("read_world", { section: "routes" })).toMatchObject({ error: "character_required" });
    expect(JSON.stringify(await multi.execute("read_world", { section: "routes", characterId: npc.id }))).not.toContain("hidden-route");
    expect(JSON.stringify(await createWorldTools({ state, role: "interaction" }).execute("read_world", { section: "routes" }))).toContain("hidden-route");
  });
  it("does not grant NPCs locations or routes discovered only by the player", async () => {
    const { state, world, npc, other } = fixture();
    const secret = "secret-location";
    const route = "secret-route";
    world.locations.push({ ...world.locations[0], id: secret, name: "密室", discoveredByDefault: false });
    world.connections.push({ id: route, fromId: npc.locationId, toId: secret, travelMinutes: 5, bidirectional: true });
    state.locationRuntime.set(secret, { id: "runtime-secret", worldId: world.id, timelineId: state.timelineId, locationId: secret, discovered: true, visitedCount: 1, occurredEventIds: [] });
    const tools = createWorldTools({ state, role: "dialogue", characterIds: [npc.id, other.id] });
    expect(JSON.stringify(await tools.execute("search_entities", { kind: "location", characterId: npc.id }))).not.toContain(secret);
    expect(JSON.stringify(await tools.execute("read_entity", { kind: "location", id: secret, characterId: npc.id }))).toContain("not_found_or_not_visible");
    expect(JSON.stringify(await tools.execute("read_world", { section: "routes", characterId: npc.id }))).not.toContain(route);

    memoryService.index.add({ ...memory(world.id), id: "location-memory", subjectIds: [npc.id], relatedEntityIds: [secret], sourceEventIds: ["location-event"] });
    other.knowledge.push({ factId: "location-memory", sourceEventId: "location-event", knowledgeKind: "rumor", learnedAt: 1 });
    npc.knowledge.push({ factId: "location-memory", sourceEventId: "location-event", knowledgeKind: "certain", learnedAt: 1 });
    // Awareness of the destination does not itself reveal an undisclosed route.
    const knownDestination = createWorldTools({ state, role: "dialogue", characterIds: [npc.id, other.id] });
    expect(JSON.stringify(await knownDestination.execute("read_entity", { kind: "location", id: secret, characterId: npc.id }))).toContain("密室");
    expect(JSON.stringify(await knownDestination.execute("read_world", { section: "routes", characterId: npc.id }))).not.toContain(route);
    expect(JSON.stringify(await knownDestination.execute("read_entity", { kind: "location", id: secret, characterId: other.id }))).toContain("not_found_or_not_visible");

    memoryService.index.add({ ...memory(world.id), id: "route-memory", subjectIds: [npc.id], relatedEntityIds: [route], sourceEventIds: ["route-event"] });
    npc.knowledge.push({ factId: "route-memory", sourceEventId: "route-event", knowledgeKind: "certain", learnedAt: 2 });
    const withRoute = createWorldTools({ state, role: "dialogue", characterIds: [npc.id, other.id] });
    expect(JSON.stringify(await withRoute.execute("read_world", { section: "routes", characterId: npc.id }))).toContain(route);
    expect(JSON.stringify(await withRoute.execute("read_world", { section: "routes", characterId: other.id }))).not.toContain(route);
  });
  it("reports original connection indices for filtered route evidence", async () => {
    const { state, npc } = fixture();
    state.world.connections.push({ id: "last-route", fromId: npc.locationId, toId: "missing-location", travelMinutes: 5, bidirectional: true });
    const index = state.world.connections.length - 1;
    const result = await createWorldTools({ state, role: "world-validation" }).execute("read_world", { section: "routes", locationId: "missing-location" });
    expect(result).toMatchObject({ data: { items: [{ id: "last-route", evidencePath: `/world/connections/${index}` }] } });
  });
  it("caches before retrieving and invalidates when the memory version changes", async () => {
    const { state, world } = fixture(); memoryService.index.add(memory(world.id));
    const search = vi.spyOn(memoryService, "search");
    await Promise.all([createWorldTools({ state, role: "interaction" }).execute("search_memories", { query: "秘密" }), createWorldTools({ state, role: "interaction" }).execute("search_memories", { query: "秘密" })]);
    expect(search).toHaveBeenCalledTimes(1);
    memoryService.index.add({ ...memory(world.id), id: "new", content: "新的秘密" });
    await createWorldTools({ state, role: "interaction" }).execute("search_memories", { query: "秘密" });
    expect(search).toHaveBeenCalledTimes(2);
  });
  it("supports bounded long-memory continuations and exact world/entity field reads", async () => {
    const { state, world, player } = fixture();
    memoryService.index.add({ ...memory(world.id), content: "甲".repeat(5000) });
    const tools = createWorldTools({ state, role: "interaction" });
    const first = await tools.execute("read_memories", { ids: ["secret"] });
    expect(JSON.stringify(first)).toContain('"nextContentOffset":4000');
    const rest = await tools.execute("read_memories", { ids: ["secret"], contentOffset: 4000 });
    expect(JSON.stringify(rest)).toContain('"nextContentOffset":null');
    expect(JSON.stringify(await tools.execute("read_entity", { kind: "character", id: player.id, path: "/alive" }))).toContain('"data":true');
    expect(JSON.stringify(await tools.execute("read_world", { section: "rules", path: "/formulas/maxHp" }))).toContain("/world/ruleset/formulas/maxHp");
    expect(JSON.stringify(await tools.execute("read_entity", { kind: "character", id: player.id, path: "/__proto__" }))).toContain("not_found");
  });
  it.each(["interaction", "narration", "world-validation"] as const)("exposes authored settings through bounded %s world queries", async role => {
    const { state, world } = fixture();
    world.geography = "环形群岛"; world.socialStructure = "船长议会";
    world.attributeDefinitions[0].description = "衡量角色对潮汐的敏感程度";
    const tools = createWorldTools({ state, role });
    expect(await tools.execute("read_world", { section: "settings", path: "/geography" })).toMatchObject({ data: { data: "环形群岛", evidencePath: "/world/geography" } });
    expect(await tools.execute("read_world", { section: "settings", path: "/socialStructure" })).toMatchObject({ data: { data: "船长议会", evidencePath: "/world/socialStructure" } });
    expect(await tools.execute("read_world", { section: "settings", path: "/attributeDefinitions/0/description" })).toMatchObject({ data: { data: "衡量角色对潮汐的敏感程度", evidencePath: "/world/attributeDefinitions/0/description" } });
    const listing = await tools.execute("read_world", { section: "settings" });
    expect(JSON.stringify(listing)).not.toContain('"evidencePath":"/world"');
    expect(await tools.execute("read_world", { section: "settings", path: "/story" })).toMatchObject({ data: { error: "not_found" } });
    expect(await tools.execute("read_world", { section: "settings", path: "/__proto__" })).toMatchObject({ data: { error: "not_found" } });
    world.geography = "大陆盆地"; world.updatedAt++;
    expect(await createWorldTools({ state, role }).execute("read_world", { section: "settings", path: "/geography" })).toMatchObject({ data: { data: "大陆盆地" } });
  });
  it("validates tools, pagination bounds, and blocks NPC mutation tools", async () => {
    const { state, npc } = fixture(); const tools = createWorldTools({ state, role: "dialogue", characterIds: [npc.id] });
    expect(await tools.execute("reserve_id", { kind: "item", key: "foo" })).toEqual({ error: "unknown_tool" });
    expect(await tools.execute("read_entity", { kind: "instance", id: "foo", timelineId: "other" })).toMatchObject({ error: "invalid_arguments" });
    expect(await tools.execute("search_entities", { limit: 1000 })).toMatchObject({ error: "invalid_arguments" });
  });
  it("reads only real source events within the pinned timeline and sequence", async () => {
    const { state } = fixture();
    const event: GameEvent = { id: "future", timelineId: "main", seq: 6, turnId: "t", type: "CHARACTER_TALKED", payload: {}, targetIds: [], occurredAt: 1, sourceActionId: "a", rulesetVersion: 1, importance: "C" };
    await eventsRepository.put(event);
    const tools = createWorldTools({ state, role: "world-validation" });
    expect(JSON.stringify(await tools.execute("read_events", { ids: ["future"] }))).toContain("not_found_or_not_visible");
  });
  it("keeps optional semantic search inside the shared request budget and query cache", async () => {
    const { state, world } = fixture();
    const config = agentConfig({ aiEmbeddings: true, taskModels: { embedding: "vectors" } });
    const budget = new AgentBudget();
    memoryService.index.add({ ...memory(world.id), embeddingModelName: "vectors", embedding: [1, 0] });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }], usage: { prompt_tokens: 7 } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const tools = createWorldTools({ state, role: "interaction", config, budget, turnId: "turn" });
    await tools.execute("search_memories", { query: "秘密" });
    await tools.execute("search_memories", { query: "秘密" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(budget.requests).toBe(1);
    expect(budget.logs[0]).toMatchObject({ channel: "embedding", agentRunId: budget.id, usage: { promptTokens: 7 } });
  });
  it("reserves stable run-local IDs without creating entities", async () => {
    const { state } = fixture(); const tools = createWorldTools({ state, role: "interaction" });
    const a = await tools.execute("reserve_id", { kind: "item", key: "new" });
    const b = await tools.execute("reserve_id", { kind: "item", key: "new" });
    expect(a).toEqual(b); expect(state.dynamicItems).toHaveLength(0);
    const otherRun = await createWorldTools({ state, role: "interaction" }).execute("reserve_id", { kind: "item", key: "new" });
    expect(a).not.toEqual(otherRun);
  });
  it("materializes and sequentially previews new definitions then acquisition without writes", () => {
    const { state, player } = fixture();
    const events = materializeAgentIds([
      { type: "ITEM_ADDED", payload: { itemId: "invented", name: "石头", description: "灰色石头" }, reason: "拾获", importance: "B" },
      { type: "ITEM_ACQUIRED", actorId: player.id, payload: { itemId: "invented", quantity: 1 }, reason: "拾获", importance: "B" },
    ], state, new Map());
    expect(events[0].payload.itemId).not.toBe("invented");
    expect(events[1].payload.itemId).toBe(events[0].payload.itemId);
    const preview = previewAgentEvents({ narration: "", proposedEvents: events }, state);
    expect(preview.validated.proposedEvents).toHaveLength(2);
    expect(preview.state.itemInstances.size).toBe(state.itemInstances.size + 1);
    expect(state.dynamicItems).toHaveLength(0);
  });
  it("keeps stable prefixes identical across turns and dynamic world additions", async () => {
    const { state } = fixture(); const a = await runtimePrefix(state, "interaction");
    state.worldTime += 60; state.lastEventSeq++;
    state.world.locations.push({ ...state.world.locations[0], id: "dynamic", name: "新地点" });
    const b = await runtimePrefix(state, "interaction");
    expect(a).toEqual(b); expect(agentPrefixCache.stats().hits).toBeGreaterThan(0);
    state.world.lore.naturalLaws.push("新法则");
    expect(await runtimePrefix(state, "interaction")).not.toEqual(a);
  });
});
