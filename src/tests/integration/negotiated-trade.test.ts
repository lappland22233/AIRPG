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
import { exportSaveJson, importSaveFile } from "@/modules/save/save-service";
import { eventsRepository } from "@/db/repositories/events-repository";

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
    npc.currencies[world.currencies[0].id] = 100;
    npc.inventory = world.items.flatMap((item) => item.maxStack === 1
      ? [{ itemId: item.id, quantity: 1, durability: 7 }, { itemId: item.id, quantity: 1, durability: 4 }]
      : [{ itemId: item.id, quantity: 2 }]);
    npcId = npc.id;
    await runtime.spawnCharacter(npc);
  });

  it("共享库存的两份承诺依次完成", async () => {
    const itemId = world.items[0].id;
    for (let i = 0; i < 2; i++) {
      await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
        terms: {}, promise: { description: "交付一件", trigger: { kind: "collect", targetId: itemId, required: 1 }, rewardGold: 5 },
      } });
    }
    for (const fulfilled of [1, 2]) {
      const result = await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId, quantity: 1, reason: "交付测试" } });
      expect(result.events.filter(event => event.type === "PROMISE_FULFILLED")).toHaveLength(1);
      expect(runtime.getState().promises.filter(promise => promise.status === "fulfilled")).toHaveLength(fulfilled);
      expect(runtime.getPlayer()!.inventory.some(item => item.itemId === itemId)).toBe(false);
    }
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
    const goldEvents = result.events.filter((event) => event.type === "GOLD_CHANGED" && event.actorId === playerId);
    expect(goldEvents.map((event) => [event.payload.delta, event.payload.balanceAfter])).toEqual([[-10, 90], [5, 95]]);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(95);
    expect(runtime.getState().characters.get(npcId)!.currencies[world.currencies[0].id]).toBe(105);
  });

  it("交易双方实际转移财物，库存不足时整批拒绝并可重放", async () => {
    const itemId = world.items[0].id;
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 3, receiveItems: [{ itemId, quantity: 1 }] },
    } });
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(1);
    expect(countInInventory(runtime.getState().characters.get(npcId)!, itemId)).toBe(1);
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(countInInventory(loaded.getState().characters.get(npcId)!, itemId)).toBe(1);
    expect(loaded.getState().characters.get(npcId)!.currencies[world.currencies[0].id]).toBe(103);
    await expect(runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveGold: 3, receiveItems: [{ itemId, quantity: 2 }] },
    } })).rejects.toThrow(/交易对象物品不足/);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(97);
  });

  it("双向批量交易保留装备实例、耐久和来源，导入后历史引用均重映射", async () => {
    const sword = world.items.find((item) => item.maxStack === 1 && item.equipSlot)!;
    const acquired = await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: sword.id, quantity: 2 } });
    const sourceEventId = acquired.events.find((event) => event.type === "ITEM_ACQUIRED")!.id;
    const original = runtime.getPlayer()!.inventory.filter((slot) => slot.itemId === sword.id).map((slot) => slot.instanceId!);
    expect(original).toHaveLength(2);
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
      terms: { giveItems: [{ itemId: sword.id, quantity: 2 }], receiveItems: [{ itemId: sword.id, quantity: 2 }] },
    } });
    const npc = runtime.getState().characters.get(npcId)!;
    expect(npc.inventory.filter((slot) => original.includes(slot.instanceId!))).toHaveLength(2);
    for (const id of original) expect(runtime.getState().itemInstances.get(id)).toMatchObject({ ownerId: npcId, sourceEventId });
    const received = runtime.getPlayer()!.inventory.filter((slot) => slot.itemId === sword.id);
    expect(received.map((slot) => slot.durability).sort()).toEqual([4, 7]);
    const imported = await importSaveFile(await exportSaveJson(world.id, runtime.timelineId));
    const loaded = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    const allEvents = await eventsRepository.byTimeline(imported.timelineId);
    const eventIds = new Set(allEvents.map((event) => event.id));
    for (const id of original) {
      const instance = loaded.getState().itemInstances.get(id)!;
      expect(instance.ownerId).toBe(npcId);
      expect(eventIds.has(instance.sourceEventId)).toBe(true);
      expect(instance.history.every((entry) => eventIds.has(entry.eventId))).toBe(true);
    }
    expect(loaded.getPlayer()!.inventory.filter((slot) => slot.itemId === sword.id).map((slot) => slot.durability).sort()).toEqual([4, 7]);
  });

  it("实例交易持久化失败时回滚双方装备与实例历史", async () => {
    const sword = world.items.find((item) => item.maxStack === 1 && item.equipSlot)!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: sword.id, quantity: 1 } });
    const id = runtime.getPlayer()!.inventory.find((slot) => slot.itemId === sword.id)!.instanceId!;
    const original = structuredClone(runtime.getState().itemInstances.get(id));
    const commit = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(new Error("写入失败"));
    try {
      await expect(runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: {
        terms: { giveItems: [{ itemId: sword.id, quantity: 1 }] },
      } })).rejects.toThrow("写入失败");
      expect(runtime.getState().itemInstances.get(id)).toEqual(original);
      expect(runtime.getPlayer()!.inventory.some((slot) => slot.instanceId === id)).toBe(true);
      expect(runtime.getState().characters.get(npcId)!.inventory.some((slot) => slot.instanceId === id)).toBe(false);
      const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
      expect(loaded.getState().itemInstances.get(id)).toEqual(original);
    } finally { commit.mockRestore(); }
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

  it("God 模式服务换物只在履行承诺后交付，并可重载", async () => {
    const definition = (await worldsRepository.get(world.id))!;
    definition.godMode = { enabled: true, directives: "" };
    await runtime.updateWorldDefinition(definition);
    const itemId = world.items[0].id;
    const offer = { service: "去码头", gold: 5 };
    const { deal } = normalizeTradeDeal({ decision: "accept", terms: { receiveItems: [{ itemId, quantity: 1 }] },
      promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id }, rewardItems: [{ itemId, quantity: 1 }] },
    }, runtime.getState(), { itemId, quantity: 1 }, offer, npcId);
    expect(deal.decision).toBe("accept");
    expect(deal.terms).toEqual({ giveGold: 5 });
    expect(deal.promise?.rewardItems).toEqual([{ itemId, quantity: 1 }]);
    const result = await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId],
      parameters: { terms: deal.terms, promise: deal.promise } });
    expect(result.events.some((event) => event.type === "PROMISE_MADE")).toBe(true);
    expect(runtime.getState().promises[0].status).toBe("pending");
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(95);
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(0);
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    expect(runtime.getState().promises[0].status).toBe("fulfilled");
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(1);
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(1);
    const loaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(loaded.getState().promises[0].status).toBe("fulfilled");
    expect(countInInventory(loaded.getPlayer()!, itemId)).toBe(1);
  });

  it("God 模式保留模型拒绝时返回的有效服务承诺，并把玩家指定物品作为报酬", async () => {
    const definition = (await worldsRepository.get(world.id))!;
    definition.godMode = { enabled: true, directives: "" };
    await runtime.updateWorldDefinition(definition);
    const itemId = world.items[0].id;
    const { deal } = normalizeTradeDeal({ decision: "refuse", line: "不行", terms: {},
      promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id } },
    }, runtime.getState(), { itemId, quantity: 1 }, { service: "去码头" }, npcId);
    expect(deal.decision).toBe("accept");
    expect(deal.promise?.rewardItems).toEqual([{ itemId, quantity: 1 }]);
    expect(deal.terms.receiveItems).toBeUndefined();
    await expect(runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId],
      parameters: { terms: deal.terms, promise: deal.promise } })).resolves.toMatchObject({ committed: true });
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(0);
  });

  it.each([
    ["缺少承诺", undefined],
    ["缺少触发条件", { description: "去码头" }],
    ["触发目标不存在", { description: "去码头", trigger: { kind: "reach", targetId: "missing-place" } }],
  ])("God 模式服务换物%s时不会把报酬变成即时交付", async (_label, promise) => {
    const definition = (await worldsRepository.get(world.id))!;
    definition.godMode = { enabled: true, directives: "" };
    await runtime.updateWorldDefinition(definition);
    const itemId = world.items[0].id;
    const { deal } = normalizeTradeDeal({ decision: "accept", terms: { receiveItems: [{ itemId, quantity: 1 }] }, promise },
      runtime.getState(), { itemId, quantity: 1 }, { service: "去码头", gold: 5 }, npcId);
    expect(deal.decision).toBe("refuse");
    expect(deal.terms).toEqual({});
    expect(deal.promise).toBeUndefined();
    expect(deal.reason).toMatch(/承诺|条件/);
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(0);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id]).toBe(100);
  });

  it("God 模式描述型物品的承诺奖励保留草稿且不重复", async () => {
    const definition = (await worldsRepository.get(world.id))!;
    definition.godMode = { enabled: true, directives: "" };
    await runtime.updateWorldDefinition(definition);
    const itemId = "god-draft-reward";
    const { deal } = normalizeTradeDeal({ decision: "accept", terms: { receiveItems: [{ itemId, quantity: 2 }] },
      itemDraft: { itemId, name: "信物", description: "特殊信物" },
      promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id }, rewardItems: [{ itemId, quantity: 2 }] },
    }, runtime.getState(), { description: "特殊信物", quantity: 2 }, { service: "去码头" }, npcId);
    expect(deal.terms.receiveItems).toBeUndefined();
    expect(deal.promise?.rewardItems).toEqual([{ itemId, quantity: 2 }]);
    expect(deal.itemDraft?.itemId).toBe(itemId);
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId],
      parameters: { terms: deal.terms, promise: deal.promise, itemDraft: deal.itemDraft } });
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(0);
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(2);
  });

  it("没有服务承诺时 God 模式物品交易仍即时交付", async () => {
    const definition = (await worldsRepository.get(world.id))!;
    definition.godMode = { enabled: true, directives: "" };
    await runtime.updateWorldDefinition(definition);
    const itemId = world.items[0].id;
    const { deal } = normalizeTradeDeal({ decision: "refuse" }, runtime.getState(), { itemId, quantity: 1 }, { gold: 5 }, npcId);
    expect(deal.promise).toBeUndefined();
    expect(deal.terms).toEqual({ giveGold: 5, receiveItems: [{ itemId, quantity: 1 }] });
    await runtime.submit({ type: "negotiated_trade", actorId: playerId, targetIds: [npcId], parameters: { terms: deal.terms } });
    expect(countInInventory(runtime.getPlayer()!, itemId)).toBe(1);
  });

  it("普通模式服务交易仍保留延迟奖励", () => {
    const itemId = world.items[0].id;
    const { deal } = normalizeTradeDeal({ decision: "accept", terms: { receiveItems: [{ itemId, quantity: 1 }] },
      promise: { description: "去码头", trigger: { kind: "reach", targetId: world.locations[1].id } },
    }, runtime.getState(), { itemId, quantity: 1 }, { service: "去码头" }, npcId);
    expect(deal.decision).toBe("accept");
    expect(deal.terms.receiveItems).toBeUndefined();
    expect(deal.promise?.rewardItems).toEqual([{ itemId, quantity: 1 }]);
  });

});
