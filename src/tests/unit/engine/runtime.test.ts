import { describe, expect, it, beforeEach } from "vitest";
import { GameRuntime, ActionRejectedError } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { countInInventory } from "@/modules/engine/inventory-engine";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;

async function setupGame(): Promise<void> {
  await resetDatabase();
  world = testWorld();
  // 与真实流程一致：世界定义先持久化，再开始游戏
  const { worldsRepository } = await import("@/db/repositories/worlds-repository");
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
  playerId = runtime.getPlayer()!.id;
}

describe("GameRuntime 回合管道", () => {
  beforeEach(async () => {
    await setupGame();
  });

  it("开始新游戏：任务实例化、玩家就位", () => {
    const state = runtime.getState();
    expect(state.quests.size).toBe(world.quests.length);
    const mainQuest = state.quests.get(world.quests[0].id)!;
    expect(mainQuest.status).toBe("available");
    expect(runtime.getPlayer()!.locationId).toBe(world.locations[0].id);
    expect(runtime.getWorldTime()).toBe(world.ruleset.time.startWorldTime);
  });

  it("移动：位置变更 + 世界时间推进", async () => {
    const dock = world.locations[1].id; // 港口码头（与灰鸦港相连）
    const before = runtime.getWorldTime();
    const result = await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: dock } });
    expect(result.committed).toBe(true);
    expect(runtime.getPlayer()!.locationId).toBe(dock);
    expect(runtime.getWorldTime()).toBeGreaterThan(before);
    expect(result.events.map((e) => e.type)).toContain("PLAYER_MOVED");
    expect(result.events.map((e) => e.type)).toContain("WORLD_TIME_ADVANCED");
  });

  it("非法移动被拒绝且状态不变", async () => {
    const cove = world.locations[4].id; // 沉船湾：无连接
    const before = { ...runtime.getState() };
    const locationBefore = runtime.getPlayer()!.locationId;
    const timeBefore = runtime.getWorldTime();
    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: cove } }),
    ).rejects.toThrow(ActionRejectedError);
    expect(runtime.getPlayer()!.locationId).toBe(locationBefore);
    expect(runtime.getWorldTime()).toBe(timeBefore);
    expect(before.turnCount).toBe(0);
  });

  it("未登记行动类型被拒绝", async () => {
    await expect(
      runtime.submit({ type: "fly_to_moon", actorId: playerId, parameters: {} }),
    ).rejects.toThrow(/未登记的行动类型/);
  });

  it("行动参数 Schema 校验", async () => {
    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: 123 } }),
    ).rejects.toThrow(/参数不合法/);
    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { unknownField: "x" } }),
    ).rejects.toThrow(/参数不合法/);
  });

  it("任务：接受 → 阶段推进 → 完成 → 奖励结算", async () => {
    const questDef = world.quests[0]; // 雾中的失踪者
    // missing_person_found 由内建条件包提供（生产语义：任务级目标完成即满足），测试不再自行注册
    // 移动到码头（stage 0 目标 reach）
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    // 接受任务
    const accept = await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: questDef.id } });
    expect(accept.events.map((e) => e.type)).toContain("QUEST_ACCEPTED");
    let quest = runtime.getState().quests.get(questDef.id)!;
    expect(quest.status).toBe("active");
    // 阶段 0 目标（reach 码头）已在移动时完成 → 应已推进到阶段 1
    expect(quest.stage).toBe(1);

    // 完成剩余阶段：talk（生成 NPC 并交谈）+ investigate custom 目标
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "教团信徒", locationId: world.locations[1].id });
    await runtime.spawnCharacter(npc);
    // 阶段 1 目标 talk：需要对应 targetId；模板中 talk 目标无 targetId → 任意交谈推进
    await runtime.submit({ type: "talk", actorId: playerId, targetIds: [npc.id] });
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[2].id } }); // 旧灯塔
    // custom 目标（find-missing）：通过 investigate 显式推进
    quest = runtime.getState().quests.get(questDef.id)!;
    const customObj = quest.objectives.find((o) => o.type === "custom")!;
    await runtime.submit({
      type: "investigate",
      actorId: playerId,
      parameters: { questId: questDef.id, objectiveId: customObj.objectiveId, progress: 1 },
    });

    quest = runtime.getState().quests.get(questDef.id)!;
    expect(quest.status).toBe("completed");
    // 奖励：经验与金币
    const player = runtime.getPlayer()!;
    expect(player.experience).toBeGreaterThanOrEqual(questDef.rewards.experience ?? 0);
    const gold = world.currencies[0].id;
    expect(player.currencies[gold] ?? 0).toBeGreaterThanOrEqual((questDef.rewards.currencies?.[gold] ?? 0) + 100);
    // 奖励物品入包
    const charm = world.items.find((i) => i.name === "铜护符")!;
    expect(countInInventory(player, charm.id)).toBe(1);
  });

  it("任务状态机：未满足前置不能接受", async () => {
    const questDef = world.quests[0];
    const quest = runtime.getState().quests.get(questDef.id)!;
    expect(quest.status).toBe("available");
    // 放弃后不能再接受
    await runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: questDef.id } });
    const state = runtime.getState();
    // 手动改为 abandoned 模拟状态机边界（经事件）
    const { applyEvent } = await import("@/modules/engine/game-state");
    applyEvent(state, {
      id: "evt-test", timelineId: runtime.timelineId, turnId: "t", seq: 999, type: "QUEST_ABANDONED",
      actorId: playerId, targetIds: [], payload: { questId: questDef.id }, occurredAt: 0,
      sourceActionId: "a", rulesetVersion: 1, importance: "B",
    });
    await expect(
      runtime.submit({ type: "accept_quest", actorId: playerId, parameters: { questId: questDef.id } }),
    ).rejects.toThrow(/无法接受/);
  });

  it("死亡角色不能执行普通行动", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "敌人", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    const { applyEvent } = await import("@/modules/engine/game-state");
    applyEvent(runtime.getState(), {
      id: "evt-death", timelineId: runtime.timelineId, turnId: "t", seq: 998, type: "CHARACTER_DIED",
      actorId: playerId, targetIds: [], payload: { characterId: playerId, cause: "测试", locationId: world.locations[0].id },
      occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S",
    });
    await expect(
      runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } }),
    ).rejects.toThrow(/已死亡/);
  });

  it("战斗：攻击产生伤害事件；死亡产生 CHARACTER_DIED", async () => {
    const enemy = createNpcCharacter(world, runtime.timelineId, {
      name: "雾蟹",
      locationId: world.locations[0].id,
      attributeBonus: { constitution: -9 }, // 低体质 → 低 HP
    });
    await runtime.spawnCharacter(enemy);
    const result = await runtime.submit({ type: "attack", actorId: playerId, targetIds: [enemy.id] });
    expect(result.events.some((e) => e.type === "DAMAGE_APPLIED")).toBe(true);
    // 连续攻击直到死亡（低 HP 敌人）
    let guard = 0;
    while (runtime.getState().characters.get(enemy.id)!.alive && guard < 30) {
      await runtime.submit({ type: "attack", actorId: playerId, targetIds: [enemy.id] });
      guard++;
    }
    const dead = runtime.getState().characters.get(enemy.id)!;
    expect(dead.alive).toBe(false);
    expect(dead.actionState).toBe("dead");
    expect(dead.deathInfo?.cause).toBeTruthy();
  });

  it("交易原子性：货币不足时整体失败，无任何状态变化", async () => {
    const gold = world.currencies[0].id;
    const player = runtime.getPlayer()!;
    player.currencies[gold] = 10;
    const potion = world.items.find((i) => i.name === "治疗药水")!;
    const merchant = createNpcCharacter(world, runtime.timelineId, {
      id: "merchant-1",
      name: "商人",
      locationId: world.locations[0].id,
    });
    merchant.inventory.push({ itemId: potion.id, quantity: 10 });
    runtime.getState().characters.set(merchant.id, merchant);
    await expect(
      runtime.submit({
        type: "trade",
        actorId: playerId,
        targetIds: [merchant.id],
        parameters: { giveGold: 999, receiveItems: [{ itemId: potion.id, quantity: 1 }] },
      }),
    ).rejects.toThrow(/货币不足/);
    // 状态未变
    expect(runtime.getPlayer()!.currencies[gold]).toBe(10);
    expect(countInInventory(runtime.getPlayer()!, potion.id)).toBe(0);
    expect(runtime.getState().turnCount).toBe(0);
  });

  it("交易成功：金币与物品同时变更", async () => {
    const gold = world.currencies[0].id;
    const potion = world.items.find((i) => i.name === "治疗药水")!;
    const merchant = createNpcCharacter(world, runtime.timelineId, {
      id: "merchant-1",
      name: "商人",
      locationId: world.locations[0].id,
    });
    merchant.inventory.push({ itemId: potion.id, quantity: 10 });
    runtime.getState().characters.set(merchant.id, merchant);
    const result = await runtime.submit({
      type: "trade",
      actorId: playerId,
      targetIds: [merchant.id],
      parameters: { giveGold: 25, receiveItems: [{ itemId: potion.id, quantity: 2 }] },
    });
    expect(result.committed).toBe(true);
    const player = runtime.getPlayer()!;
    expect(player.currencies[gold]).toBe(50);
    expect(countInInventory(player, potion.id)).toBe(2);
  });

  it("使用药水恢复生命并消耗物品", async () => {
    const potion = world.items.find((i) => i.name === "治疗药水")!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 2 } });
    const player = runtime.getPlayer()!;
    player.hp = 50;
    const maxHp = player.maxHp;
    await runtime.submit({ type: "use_item", actorId: playerId, parameters: { itemId: potion.id, quantity: 1 } });
    expect(runtime.getPlayer()!.hp).toBe(Math.min(maxHp, 50 + 20));
    expect(countInInventory(runtime.getPlayer()!, potion.id)).toBe(1);
  });

  it("装备/卸下：装备加成进入最终属性", async () => {
    const sword = world.items.find((i) => i.name === "生锈的短剑")!;
    await runtime.submit({ type: "grant_item", actorId: playerId, parameters: { itemId: sword.id, quantity: 1 } });
    await runtime.submit({ type: "equip", actorId: playerId, parameters: { itemId: sword.id } });
    let player = runtime.getPlayer()!;
    expect(player.equipment.main_hand).toBeTruthy();
    await runtime.submit({ type: "unequip", actorId: playerId, parameters: { slot: "main_hand" } });
    player = runtime.getPlayer()!;
    expect(player.equipment.main_hand).toBeFalsy();
    expect(countInInventory(player, sword.id)).toBe(1);
  });

  it("幂等：同一 actionId 重复提交不产生重复事件", async () => {
    const actionId = "action-idem-1";
    const first = await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id }, actionId });
    const seqCount = first.events.length;
    const second = await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id }, actionId });
    expect(second.duplicate).toBe(true);
    expect(second.events.length).toBe(seqCount);
    expect(runtime.getState().turnCount).toBe(1);
  });

  it("事件序号单调递增且连续", async () => {
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 2 } });
    const { EventStore } = await import("@/modules/engine/event-store");
    const store = new EventStore(world.id, runtime.timelineId);
    const events = await store.loadAll();
    expect(events.length).toBeGreaterThan(0);
    const chain = store.verifyChain(events);
    expect(chain.ok).toBe(true);
    for (let i = 1; i < events.length; i++) {
      expect(events[i].seq).toBe(events[i - 1].seq + 1);
    }
  });

  it("从数据库重建 runtime：状态与事件日志一致", async () => {
    await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[1].id } });
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 3 } });
    const gold = world.currencies[0].id;
    await runtime.submit({ type: "grant_gold", actorId: playerId, parameters: { amount: 50 } });

    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.getPlayer()!.locationId).toBe(world.locations[1].id);
    expect(reloaded!.getWorldTime()).toBe(runtime.getWorldTime());
    expect(reloaded!.getPlayer()!.currencies[gold]).toBe(150);
    expect(reloaded!.getState().turnCount).toBe(runtime.getState().turnCount);
    // 重建后继续行动
    const result = await reloaded!.submit({ type: "move", actorId: playerId, parameters: { toLocationId: world.locations[0].id } });
    expect(result.committed).toBe(true);
  });

  it("P1-4 串行化：并发 submit 全部成功且 seq 连续、无冲突", async () => {
    const { EventStore } = await import("@/modules/engine/event-store");
    const store = new EventStore(world.id, runtime.timelineId);
    const before = (await store.loadAll()).length;

    const results = await Promise.all([
      runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }),
      runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }),
      runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } }),
    ]);
    expect(results.every((r) => r.committed)).toBe(true);

    const events = await store.loadAll();
    expect(events.map((e) => e.seq)).toEqual(Array.from({ length: events.length }, (_, i) => i + 1));
    expect(runtime.getState().lastEventSeq).toBe(events.length);
    expect(events.length).toBeGreaterThan(before);
    // 三次提交都在（没有因并发而丢失状态推进）
    expect(runtime.getState().turnCount).toBe(3);
    expect(store.verifyChain(events).ok).toBe(true);
  });

  it("P1-3 verifyEventChain：连续前缀只统计到首次断裂为止", async () => {
    const { verifyEventChain } = await import("@/modules/engine/event-store");
    const make = (seqs: number[]) =>
      seqs.map((seq) => ({ id: `evt-${seq}`, seq }) as unknown as Parameters<typeof verifyEventChain>[0][number]);
    const report = verifyEventChain(make([1, 3, 4, 5]));
    expect(report.ok).toBe(false);
    expect(report.lastValidSeq).toBe(1);
    expect(report.firstGapAt).toBe(2);
    const clean = verifyEventChain(make([1, 2, 3]));
    expect(clean.ok).toBe(true);
    expect(clean.lastValidSeq).toBe(3);
    expect(clean.firstGapAt).toBe(0);
  });

  it("P1-3 spawnCharacter 写失败：内存状态与战斗会话一并回退，日志无新事件", async () => {
    const { EventStore } = await import("@/modules/engine/event-store");
    const { TransactionEngine } = await import("@/modules/engine/transaction-engine");
    const { vi } = await import("vitest");
    const store = new EventStore(world.id, runtime.timelineId);
    const eventsBefore = (await store.loadAll()).length;
    const seqBefore = runtime.getState().lastEventSeq;
    const charactersBefore = runtime.getState().characters.size;

    const npc = createNpcCharacter(world, runtime.timelineId, { name: "回退测试 NPC", locationId: world.locations[0].id });
    const spy = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(new Error("模拟写入失败"));
    try {
      await expect(runtime.spawnCharacter(npc)).rejects.toThrow(/模拟写入失败/);
    } finally {
      spy.mockRestore();
    }

    expect(runtime.getState().characters.has(npc.id)).toBe(false);
    expect(runtime.getState().characters.size).toBe(charactersBefore);
    expect(runtime.getState().lastEventSeq).toBe(seqBefore);
    expect((await store.loadAll()).length).toBe(eventsBefore);
    // 回退后仍可继续正常生成角色（seq 无空洞）
    const ok = await runtime.spawnCharacter(npc);
    expect(ok.committed).toBe(true);
    expect(store.verifyChain(await store.loadAll()).ok).toBe(true);
  });

  it("P1-4 唯一索引冲突：映射为可读文案（提示刷新重建运行时）", async () => {
    const { TransactionEngine } = await import("@/modules/engine/transaction-engine");
    const { vi } = await import("vitest");
    const conflict = Object.assign(new Error("Key already exists in the object store."), { name: "ConstraintError" });
    const spy = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(conflict);
    try {
      const failure = await runtime
        .submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } })
        .then(() => null)
        .catch((e: unknown) => e as Error);
      expect(failure).not.toBeNull();
      expect(failure!.message).toMatch(/写入冲突/);
      expect(failure!.message).toMatch(/刷新页面/);
    } finally {
      spy.mockRestore();
    }
    // 回退后状态未变，可继续提交
    const after = await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
    expect(after.committed).toBe(true);
  });

  it("跨会话幂等：新 runtime 提交同一 actionId 返回持久记录", async () => {
    const actionId = "action-cross-session";
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 }, actionId });
    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    const result = await reloaded!.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 }, actionId });
    expect(result.duplicate).toBe(true);
    expect(reloaded!.getState().turnCount).toBe(1);
  });
});
