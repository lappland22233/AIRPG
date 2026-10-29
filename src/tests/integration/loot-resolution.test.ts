import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eventsRepository } from "@/db/repositories/events-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { TransactionEngine } from "@/modules/engine/transaction-engine";
import { createSnapshot } from "@/modules/save/snapshot-manager";
import { createBranch, rollbackTimeline } from "@/modules/save/timeline-manager";
import { exportSaveJson, importSaveFile } from "@/modules/save/save-service";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { LootDrop } from "@/types/loot";

async function victoriousRuntime(mode: "manual" | "prompt" = "manual", options: { quantity?: number; favorability?: number } = {}): Promise<{ runtime: GameRuntime; drop: LootDrop; goldId: string }> {
  const world = testWorld();
  world.npcs = [];
  world.quests = [];
  world.story = undefined;
  world.intro = undefined;
  world.ruleset.endingConditions = [];
  world.ruleset.combat = { ...world.ruleset.combat, turnOrder: "speed", actionPointsPerTurn: 1, lootRules: mode, deathEnabled: true };
  world.ruleset.formulas.hitChance = "100";
  world.items.find((item) => item.name === "治疗药水")!.maxStack = 10;
  const runtime = await startTemplateWorld(world);
  const player = runtime.getPlayer()!;
  const enemy = createNpcCharacter(world, runtime.timelineId, {
    name: "携带奖励的对手", locationId: player.locationId,
    attributeBonus: { agility: -100 },
  });
  const potionId = world.items.find((item) => item.name === "治疗药水")!.id;
  const goldId = world.currencies[0].id;
  enemy.hp = 1;
  enemy.inventory = [{ itemId: potionId, quantity: options.quantity ?? 2 }];
  enemy.currencies[goldId] = 20;
  if (options.favorability !== undefined) enemy.relationships[player.id] = {
    dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 }, favorability: options.favorability, updatedAt: 0, sourceEventIds: [],
  };
  await runtime.spawnCharacter(enemy);
  await runtime.startCombat([enemy.id]);
  // 固定种子 + 98% 命中上限：种子1的首次命中值在范围内，仍按真实战斗结算。
  await runtime.combatAct({ actorId: player.id, kind: "attack", targetId: enemy.id });
  expect(runtime.getCombat()?.status).toBe("won");
  const pending = [...runtime.getState().pendingLoot.values()];
  expect(pending).toHaveLength(1);
  expect(runtime.getPlayer()!.inventory).toHaveLength(0);
  return { runtime, drop: pending[0], goldId };
}

describe("战利品领取事务与存档恢复", () => {
  beforeEach(async () => {
    await resetDatabase();
    vi.spyOn(Date, "now").mockReturnValue(1);
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["manual", "prompt"] as const)("%s 模式领取超过堆叠上限的奖励并保持事务与刷新一致", async mode => {
    const { runtime, drop, goldId } = await victoriousRuntime(mode, { quantity: 10, favorability: 100 });
    expect(drop.items[0].quantity).toBe(14);
    const request = { dropId: drop.id, kind: "claim" as const, all: true, actionId: `oversized-${mode}` };
    const before = runtime.serialize();
    const commit = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(new Error("模拟数据库写失败"));
    await expect(runtime.resolveLoot(request)).rejects.toThrow(/写失败/);
    expect(runtime.serialize()).toEqual(before);
    commit.mockRestore();
    const result = await runtime.resolveLoot(request);
    expect(result.events.filter(event => event.type === "ITEM_ACQUIRED").map(event => event.payload.quantity)).toEqual([10, 4]);
    const reloaded = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(reloaded.getPlayer()!.inventory.filter(slot => slot.itemId === drop.items[0].itemId).map(slot => slot.quantity)).toEqual([10, 4]);
    expect(reloaded.getPlayer()!.currencies[goldId]).toBe(27);
    expect(reloaded.getState().pendingLoot.size).toBe(0);
    expect((await reloaded.resolveLoot(request)).duplicate).toBe(true);
  });

  it("同一领取请求并发重试和刷新后重试都只发放一次，不推进回合或世界时间", async () => {
    const { runtime, drop, goldId } = await victoriousRuntime("prompt");
    const before = runtime.serialize();
    const request = { dropId: drop.id, kind: "claim" as const, all: true, actionId: "loot-repeat-test" };
    const results = await Promise.all([runtime.resolveLoot(request), runtime.resolveLoot(request)]);
    expect(results.filter((result) => result.duplicate)).toHaveLength(1);
    expect(runtime.getPlayer()!.currencies[goldId]).toBe(20);
    expect(runtime.getState().pendingLoot.size).toBe(0);
    expect(runtime.getState().turnCount).toBe(before.turnCount);
    expect(runtime.getWorldTime()).toBe(before.worldTime);
    const refreshed = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    const result = await refreshed.resolveLoot(request);
    expect(result.duplicate).toBe(true);
    expect(refreshed.getPlayer()!.currencies[goldId]).toBe(20);
    expect(refreshed.getState().turnCount).toBe(before.turnCount);
  });

  it("提交失败完整回滚清单、财产和日志，随后可用同一请求重试", async () => {
    const { runtime, drop, goldId } = await victoriousRuntime();
    const before = runtime.serialize();
    const beforeEvents = await eventsRepository.byTimeline(runtime.timelineId);
    const commit = vi.spyOn(TransactionEngine.prototype, "commit").mockRejectedValueOnce(new Error("模拟数据库写失败"));
    const request = { dropId: drop.id, kind: "claim" as const, all: true, actionId: "loot-write-failure" };
    await expect(runtime.resolveLoot(request)).rejects.toThrow(/写失败/);
    expect(runtime.serialize()).toEqual(before);
    expect(await eventsRepository.byTimeline(runtime.timelineId)).toEqual(beforeEvents);
    commit.mockRestore();
    const refreshed = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(refreshed.getState().pendingLoot.get(drop.id)).toEqual(drop);
    await refreshed.resolveLoot(request);
    expect(refreshed.getPlayer()!.currencies[goldId]).toBe(20);
    expect(refreshed.getState().pendingLoot.size).toBe(0);
  });

  it("快照保存未领取内容，分支领取独立，回档后恢复待领包", async () => {
    const { runtime, drop, goldId } = await victoriousRuntime();
    const checkpoint = await createSnapshot(runtime, "manual");
    const branch = await createBranch(runtime.worldId, runtime.timelineId, checkpoint!.seq);
    const branched = (await GameRuntime.load(runtime.worldId, branch.id))!;
    expect(branched.getState().pendingLoot.get(drop.id)).toEqual(drop);
    await branched.resolveLoot({ dropId: drop.id, kind: "claim", all: true });
    const parent = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(parent.getPlayer()!.currencies[goldId] ?? 0).toBe(0);
    expect(parent.getState().pendingLoot.has(drop.id)).toBe(true);
    await parent.resolveLoot({ dropId: drop.id, kind: "claim", currencyIds: [goldId] });
    expect(parent.getPlayer()!.currencies[goldId]).toBe(20);
    await rollbackTimeline(runtime.worldId, runtime.timelineId, checkpoint!.seq);
    const rolledBack = (await GameRuntime.load(runtime.worldId, runtime.timelineId))!;
    expect(rolledBack.getState().pendingLoot.get(drop.id)).toEqual(drop);
    expect(rolledBack.getPlayer()!.currencies[goldId] ?? 0).toBe(0);
    expect(rolledBack.getState().turnCount).toBe(checkpoint!.turnCount);
    const branchAfter = (await GameRuntime.load(runtime.worldId, branch.id))!;
    expect(branchAfter.getPlayer()!.currencies[goldId]).toBe(20);
    expect(branchAfter.getState().pendingLoot.size).toBe(0);
  });

  it("部分领取后的导出导入保留剩余清单，不重复发放已领财产", async () => {
    const { runtime, drop, goldId } = await victoriousRuntime();
    await runtime.resolveLoot({ dropId: drop.id, kind: "claim", currencyIds: [goldId] });
    await createSnapshot(runtime, "manual");
    const json = await exportSaveJson(runtime.worldId, runtime.timelineId);
    expect(JSON.parse(json).formatVersion).toBe(4);
    const imported = await importSaveFile(json);
    const restored = (await GameRuntime.load(imported.worldId, imported.timelineId))!;
    const remaining = restored.getState().pendingLoot.get(drop.id)!;
    expect(remaining.currencies).toEqual({});
    expect(remaining.items).toEqual(drop.items);
    expect(restored.getPlayer()!.currencies[goldId]).toBe(20);
    await restored.resolveLoot({ dropId: drop.id, kind: "claim", all: true });
    expect(restored.getPlayer()!.currencies[goldId]).toBe(20);
    expect(restored.getPlayer()!.inventory.find((slot) => slot.itemId === drop.items[0].itemId)?.quantity).toBe(2);
    expect(restored.getState().pendingLoot.size).toBe(0);
    expect(restored.getState().turnCount).toBe(runtime.getState().turnCount);
  });
});
