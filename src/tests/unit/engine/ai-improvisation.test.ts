/**
 * AI 即兴发挥（NPC_ADDED / ITEM_ADDED）：
 * - 归约幂等、结构合法才落地（id/地点/长度/稀有度）
 * - 即兴 NPC 带个性提示词，可当场入队；即兴物品可立刻用 ITEM_ACQUIRED 发放
 * - 动态物品随快照持久化（否则快照之后的回放会丢失定义）
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { applyEvent, deserializeState, serializeState, type GameState } from "@/modules/engine/game-state";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, ProposedEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let state: GameState;
let playerId: string;
let homeId: string;

function reducerEvent(type: string, payload: Record<string, unknown>): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-impro",
    seq: state.lastEventSeq + 1,
    type,
    actorId: playerId,
    targetIds: [],
    payload,
    occurredAt: state.worldTime,
    sourceActionId: "action-impro",
    rulesetVersion: state.rulesetVersion,
    importance: "A",
  };
}

function npcProposal(overrides: Record<string, unknown> = {}): ProposedEvent {
  return {
    type: "NPC_ADDED",
    actorId: playerId,
    payload: {
      newNpcId: "npc-tinker",
      name: "补锅匠",
      description: "在废墟间修理旧零件的老人，知道哪条街不能走。",
      personality: "说话慢、爱讲价钱，但不会骗熟人。",
      locationId: homeId,
      level: 3,
      reason: "剧情需要一位向导",
      ...overrides,
    },
    reason: "AI 提议",
    importance: "A",
  };
}

function itemProposal(overrides: Record<string, unknown> = {}): ProposedEvent {
  return {
    type: "ITEM_ADDED",
    actorId: playerId,
    payload: {
      itemId: "item-rusted-gear",
      name: "锈蚀齿轮",
      description: "从龙门吊上拆下来的齿轮，还能换点钱或当配重。",
      category: "材料",
      rarity: "uncommon",
      reason: "拾荒获得",
      ...overrides,
    },
    reason: "AI 提议",
    importance: "A",
  };
}

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
  runtime = await startTemplateWorld(world);
  state = runtime.getState();
  playerId = runtime.getPlayer()!.id;
  homeId = runtime.getPlayer()!.locationId;
});

describe("AI 即兴新增角色（NPC_ADDED）", () => {
  it("合法提议通过；归约后角色出现在世界，带个性提示词，幂等", () => {
    expect(verifyProposalEvent(npcProposal(), state).ok).toBe(true);

    applyEvent(state, reducerEvent("NPC_ADDED", npcProposal().payload));
    const npc = state.characters.get("npc-tinker")!;
    expect(npc.name).toBe("补锅匠");
    expect(npc.personality).toMatch(/爱讲价钱/);
    expect(npc.locationId).toBe(homeId);
    expect(npc.level).toBe(3);

    // 幂等：重复归约不覆盖、不重复
    applyEvent(state, reducerEvent("NPC_ADDED", npcProposal().payload));
    expect([...state.characters.values()].filter((c) => c.id === "npc-tinker")).toHaveLength(1);
  });

  it("可当场入队（isCompanion）", () => {
    applyEvent(state, reducerEvent("NPC_ADDED", npcProposal({ isCompanion: true }).payload));
    expect(state.party).toEqual(["npc-tinker"]);
  });

  it("守卫：id 非法/重复、地点不存在、名称或描述过长、等级越界、阵营不存在 都被剔除", () => {
    applyEvent(state, reducerEvent("NPC_ADDED", npcProposal().payload)); // 先占住 id
    const cases: Array<{ label: string; patch: Record<string, unknown>; expect: RegExp }> = [
      { label: "id 非法", patch: { newNpcId: "坏 id" }, expect: /id 非法/ },
      { label: "id 重复", patch: {}, expect: /角色已存在/ },
      { label: "缺名称", patch: { newNpcId: "npc-x", name: "  " }, expect: /缺少名称/ },
      { label: "名称过长", patch: { newNpcId: "npc-x", name: "名".repeat(21) }, expect: /名称过长/ },
      { label: "缺描述", patch: { newNpcId: "npc-x", description: "" }, expect: /缺少描述/ },
      // 通用载荷地点引用检查会先一步拒绝（同样正确）
      { label: "地点不存在", patch: { newNpcId: "npc-x", locationId: "loc-nowhere" }, expect: /地点不存在|不存在的地点/ },
      { label: "等级越界", patch: { newNpcId: "npc-x", level: 999 }, expect: /等级必须在/ },
      { label: "阵营不存在", patch: { newNpcId: "npc-x", factionId: "faction-nope" }, expect: /阵营不存在/ },
      { label: "个性过长", patch: { newNpcId: "npc-x", personality: "字".repeat(201) }, expect: /个性提示词过长/ },
    ];
    for (const item of cases) {
      const result = verifyProposalEvent(npcProposal(item.patch), state);
      expect(result.ok, item.label).toBe(false);
      expect(!result.ok && result.reason, item.label).toMatch(item.expect);
    }
  });
});

describe("对话触发 NPC 移动（NPC_MOVED）", () => {
  it("允许存活 NPC 沿已知路线进入/离开场景，并更新其地点", () => {
    applyEvent(state, reducerEvent("NPC_ADDED", npcProposal().payload));
    const npc = state.characters.get("npc-tinker")!;
    const route = state.world.connections.find((connection) => connection.fromId === homeId || connection.toId === homeId)!;
    const destination = route.fromId === homeId ? route.toId : route.fromId;
    const proposal: ProposedEvent = {
      type: "NPC_MOVED",
      actorId: npc.id,
      payload: { characterId: npc.id, fromLocationId: homeId, toLocationId: destination, reason: "应邀前往邻近地点" },
      reason: "NPC 接受同行邀请",
      importance: "B",
    };

    expect(verifyProposalEvent(proposal, state).ok).toBe(true);
    expect(verifyProposalEvent({ ...proposal, payload: { ...proposal.payload, fromLocationId: destination } }, state).ok).toBe(false);
    applyEvent(state, reducerEvent("NPC_MOVED", proposal.payload));
    expect(state.characters.get(npc.id)?.locationId).toBe(destination);
  });

  it("像玩家移动一样执行路线通行条件", () => {
    const forest = world.locations.find((location) => location.name === "雾霭森林")!;
    const cove = world.locations.find((location) => location.name === "沉船湾")!;
    const route = world.connections.find((connection) => connection.fromId === forest.id && connection.toId === cove.id)!;
    expect(route.conditions?.length).toBeGreaterThan(0);
    applyEvent(state, reducerEvent("NPC_ADDED", npcProposal({ locationId: forest.id }).payload));
    const npc = state.characters.get("npc-tinker")!;
    const proposal: ProposedEvent = {
      type: "NPC_MOVED",
      actorId: npc.id,
      payload: { characterId: npc.id, fromLocationId: forest.id, toLocationId: cove.id, reason: "前往沉船湾" },
      reason: "NPC 沿路线移动",
      importance: "B",
    };

    state.worldTime = 300;
    expect(verifyProposalEvent(proposal, state)).toMatchObject({ ok: false });
    state.worldTime = 0;
    expect(verifyProposalEvent(proposal, state).ok).toBe(true);
  });
});

describe("AI 即兴新增物品（ITEM_ADDED）", () => {
  it("合法提议通过；归约后物品定义可查，且能立刻发放实例；快照往返保留", () => {
    expect(verifyProposalEvent(itemProposal(), state).ok).toBe(true);
    applyEvent(state, reducerEvent("ITEM_ADDED", itemProposal().payload));
    const item = state.world.items.find((i) => i.id === "item-rusted-gear")!;
    expect(item.name).toBe("锈蚀齿轮");
    expect(item.rarity).toBe("uncommon");
    expect(state.dynamicItems.map((i) => i.id)).toEqual(["item-rusted-gear"]);

    // 立刻发放给玩家（ITEM_ACQUIRED 引用新物品应通过引用检查）
    applyEvent(state, reducerEvent("ITEM_ACQUIRED", { itemId: item.id, quantity: 2 }));
    expect(state.characters.get(playerId)!.inventory.some((s) => s.itemId === item.id)).toBe(true);

    // 快照往返：世界文档不含动态物品，靠叠加层恢复
    const serialized = serializeState(state);
    expect(serialized.addedItems?.map((i) => i.id)).toEqual(["item-rusted-gear"]);
    const restored = deserializeState(serialized, testWorld(), state.timelineId);
    expect(restored.world.items.some((i) => i.id === "item-rusted-gear")).toBe(true);

    // 幂等
    applyEvent(state, reducerEvent("ITEM_ADDED", itemProposal().payload));
    expect(state.world.items.filter((i) => i.id === "item-rusted-gear")).toHaveLength(1);
  });

  it("守卫：id 非法/重复、名称或描述过长、稀有度非法 都被剔除", () => {
    applyEvent(state, reducerEvent("ITEM_ADDED", itemProposal().payload));
    const cases: Array<{ label: string; patch: Record<string, unknown>; expect: RegExp }> = [
      { label: "id 非法", patch: { itemId: "坏 id" }, expect: /id 非法/ },
      { label: "id 重复", patch: {}, expect: /物品已存在/ },
      { label: "名称过长", patch: { itemId: "item-x", name: "名".repeat(31) }, expect: /名称过长/ },
      { label: "描述过长", patch: { itemId: "item-x", description: "描".repeat(301) }, expect: /描述过长/ },
      { label: "稀有度非法", patch: { itemId: "item-x", rarity: "mythic" }, expect: /稀有度非法/ },
    ];
    for (const item of cases) {
      const result = verifyProposalEvent(itemProposal(item.patch), state);
      expect(result.ok, item.label).toBe(false);
      expect(!result.ok && result.reason, item.label).toMatch(item.expect);
    }
  });
});
