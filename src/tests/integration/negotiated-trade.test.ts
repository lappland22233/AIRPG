import { beforeEach, describe, expect, it, vi } from "vitest";
import { TransactionEngine } from "@/modules/engine/transaction-engine";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { countInInventory } from "@/modules/engine/inventory-engine";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import type { WorldDefinition } from "@/types";
import { buildTradePrompt, normalizeTradeDeal } from "@/modules/ai/trade-service";

describe("协商交易的原子结算", () => {
  let world: WorldDefinition;
  let runtime: GameRuntime;
  let playerId: string;
  let npcId: string;
  beforeEach(async () => {
    await resetDatabase();
    world = testWorld();
    await worldsRepository.put(world);
    runtime = await GameRuntime.startNewGame(world, { name: "玩家", startLocationId: world.locations[0].id, startingGold: 100 });
    playerId = runtime.getPlayer()!.id;
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "商人", locationId: world.locations[0].id });
    npcId = npc.id;
    await runtime.spawnCharacter(npc);
  });

  it("混合条款、角色和承诺报酬一同提交，达成条件后只发放一次", async () => {
    const result = await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 10, receiveCharacters: ["trade-companion"] },
      characterDraft: { newNpcId: "trade-companion", name: "同行者", description: "商队护卫" },
      itemDraft: { itemId: "trade-reward", name: "报酬", description: "特别的奖品" },
      promise: { description: "到码头去", trigger: { kind: "reach", targetId: world.locations[1].id, required: 1 }, rewardGold: 7, rewardItems: [{ itemId: "trade-reward", quantity: 2 }] },
    } });
    expect(result.events.map((e) => e.type)).toEqual(expect.arrayContaining(["NPC_ADDED", "ITEM_ADDED", "GOLD_CHANGED", "COMPANION_RECRUITED", "PROMISE_MADE"]));
    expect(runtime.getState().party).toContain("trade-companion");
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(90);
    expect(runtime.getState().promises[0]).toMatchObject({ status: "pending", trigger: { kind: "reach", targetId: world.locations[1].id, required: 1 }, rewardGold: 7, rewardItems: [{ itemId: "trade-reward", quantity: 2 }] });
    expect(countInInventory(runtime.getPlayer()!, "trade-reward")).toBe(0);
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    expect(runtime.getState().promises[0].status).toBe("fulfilled");
    expect(countInInventory(runtime.getPlayer()!, "trade-reward")).toBe(2);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(97);
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    expect(countInInventory(runtime.getPlayer()!, "trade-reward")).toBe(2);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(97);
  });

  it("承诺奖励的装备实例重放后与装备引用保持一致", async () => {
    const reward = world.items.find((item) => item.maxStack === 1 && item.equipSlot)!;
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: {}, promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id }, rewardItems: [{ itemId: reward.id, quantity: 1 }] },
    } });
    const result = await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    const acquired = result.events.find((event) => event.type === "ITEM_ACQUIRED" && event.payload.itemId === reward.id)!;
    expect(typeof acquired.payload.instanceId).toBe("string");
    const instanceId = String(acquired.payload.instanceId);
    await runtime.submit({ type: "equip", actorId: playerId, parameters: { itemId: reward.id } });
    expect(runtime.getPlayer()!.equipment[reward.equipSlot!]).toBe(instanceId);

    // Force a complete event replay, rather than trusting a snapshot taken after acquisition.
    const snapshots = await snapshotsRepository.byTimeline(runtime.timelineId);
    await snapshotsRepository.deleteMany(snapshots.map((snapshot) => snapshot.id));
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(loaded.getPlayer()!.equipment[reward.equipSlot!]).toBe(instanceId);
    expect(loaded.getState().itemInstances.get(instanceId)).toEqual(runtime.getState().itemInstances.get(instanceId));
    await loaded.submit({ type: "unequip", actorId: playerId, parameters: { slot: reward.equipSlot } });
    expect(loaded.getPlayer()!.inventory.some((slot) => slot.instanceId === instanceId)).toBe(true);
  });

  it("只有玩家与目标交谈才兑现交谈承诺", async () => {
    const other = createNpcCharacter(world, runtime.timelineId, { name: "旁人", locationId: world.locations[0].id });
    await runtime.spawnCharacter(other);
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: {}, promise: { description: "与商人交谈", trigger: { kind: "talk", targetId: npcId }, rewardGold: 5 },
    } });
    const proposal = await runtime.submitProposals({ actionId: "npc-talk", turnId: "npc-talk-turn", events: [{
      type: "CHARACTER_TALKED", actorId: other.id, targetIds: [npcId], payload: { characterId: npcId, topic: "天气" }, reason: "NPC 交谈", importance: "C",
    }] });
    expect(proposal.committed).toBe(true);
    expect(runtime.getState().promises[0].status).toBe("pending");
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(100);
    await runtime.submit({ type: "talk", actorId: playerId, targetIds: [npcId], parameters: { topic: "约定" } });
    expect(runtime.getState().promises[0].status).toBe("fulfilled");
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(105);
  });

  it("双向金币交易的事件余额反映前面已支付的金额", async () => {
    const result = await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 10, receiveGold: 5 },
    } });
    const goldEvents = result.events.filter((event) => event.type === "GOLD_CHANGED");
    expect(goldEvents.map((event) => [event.payload.delta, event.payload.balanceAfter])).toEqual([[-10, 90], [5, 95]]);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(95);
  });

  it("后续条款校验失败时不会留下货币变动、草拟定义或承诺", async () => {
    await expect(runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 10, receiveCharacters: ["missing-character"] },
      itemDraft: { itemId: "trade-reward", name: "报酬", description: "特别的奖品" },
      promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id }, rewardItems: [{ itemId: "trade-reward", quantity: 1 }] },
    } })).rejects.toThrow();
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(100);
    expect(runtime.getState().world.items.some((i) => i.id === "trade-reward")).toBe(false);
    expect(runtime.getState().promises).toHaveLength(0);
    expect(runtime.getState().party).not.toContain("missing-character");
  });

  it("拒绝无法判定的承诺", async () => {
    await expect(runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 10 }, promise: { description: "帮个忙" },
    } })).rejects.toThrow();
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(100);
  });
  it("协商报价与即时物品、角色条款同时生效", async () => {
    const item = world.items.find((i) => i.buyPrice && i.buyPrice !== 3)!;
    expect(item).toBeDefined();
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 3, receiveItems: [{ itemId: item.id, quantity: 1 }], receiveCharacters: ["trade-friend"] },
      characterDraft: { newNpcId: "trade-friend", name: "旅人", description: "同行的旅人" },
    } });
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(97);
    expect(countInInventory(runtime.getPlayer()!, item.id)).toBe(1);
    expect(runtime.getState().party).toContain("trade-friend");
  });

  it("规范化显式承诺报酬并在提示词中提供可用目标与完整样例", () => {
    const state = runtime.getState();
    const { deal } = normalizeTradeDeal({ decision: "accept", terms: {},
      itemDraft: { itemId: "reward-item", name: "报酬", description: "特殊报酬" },
      promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id }, rewardGold: 7, rewardItems: [{ itemId: "reward-item", quantity: 2 }] },
    }, state, { quantity: 1 }, {}, npcId);
    expect(deal.promise).toMatchObject({ rewardGold: 7, rewardItems: [{ itemId: "reward-item", quantity: 2 }] });
    expect(deal.itemDraft?.itemId).toBe("reward-item");
    const prompt = buildTradePrompt(state, npcId, { quantity: 1 }, {});
    expect(prompt.user).toContain(world.locations[1].id);
    expect(prompt.system).toContain("合理交易优先接受或提出具体可行的还价");
    expect(prompt.system).toContain("无权交易或其他具体理由时仍可拒绝");
    const example = JSON.parse(prompt.user.split("\n").at(-1)!);
    expect(example.promise.trigger).toMatchObject({ kind: "reach", targetId: world.locations[0].id });
  });

  it("丢弃无效承诺时不会保留其中引用的物品草稿", () => {
    const { deal } = normalizeTradeDeal({ decision: "accept", terms: { giveGold: 2 },
      itemDraft: { itemId: "reward-item", name: "报酬", description: "特殊报酬" },
      promise: { description: "去码头", rewardItems: [{ itemId: "reward-item", quantity: 1 }] },
    }, runtime.getState(), { quantity: 1 }, {}, npcId);
    expect(deal.decision).toBe("refuse");
    expect(deal.itemDraft).toBeUndefined();
  });

  it("持久化失败回滚内存状态，重试成功后 actionId 保持幂等", async () => {
    const action = { type: "negotiated_trade", actorId: playerId, targetIds: [npcId], actionId: "atomic-trade", parameters: {
      terms: { giveGold: 4, receiveCharacters: ["trade-friend"] },
      characterDraft: { newNpcId: "trade-friend", name: "旅人", description: "同行的旅人" },
    } };
    const commit = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(new Error("写入失败"));
    try {
      await expect(runtime.submit(action)).rejects.toThrow("写入失败");
      expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(100);
      expect(runtime.getState().characters.has("trade-friend")).toBe(false);
      const loaded = await GameRuntime.load(world.id, runtime.timelineId);
      expect(loaded!.getState().characters.has("trade-friend")).toBe(false);
      const first = await runtime.submit(action);
      const again = await runtime.submit(action);
      expect(first.committed).toBe(true);
      expect(again.duplicate).toBe(true);
      expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(96);
      expect(runtime.getState().party.filter((id) => id === "trade-friend")).toHaveLength(1);
    } finally { commit.mockRestore(); }
  });

  it("重复列出的支出物品不会造成透支或部分转移", async () => {
    const itemId = world.items.find((item) => item.maxStack >= 2)!.id;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId, quantity: 2, reason: "测试" } });
    await expect(runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveItems: [{ itemId, quantity: 2 }, { itemId, quantity: 2 }], receiveGold: 5 },
    } })).rejects.toThrow();
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(2);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(100);
  });

});
