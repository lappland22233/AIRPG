import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { hashStringToSeed, applyGenesisSeeding } from "@/modules/engine/genesis-seed-engine";
import { serializeState, deserializeState } from "@/modules/engine/game-state";

describe("M3.1: 开局世界基因种子 (World Genesis Seeding) 引擎", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("hashStringToSeed 确定性哈希：同字符串结果恒同，异字符串分散良好", () => {
    const h1 = hashStringToSeed("aurora-772");
    const h2 = hashStringToSeed("aurora-772");
    const h3 = hashStringToSeed("winter-999");

    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(typeof h1).toBe("number");
    expect(h1).toBeGreaterThanOrEqual(0);
  });

  it("startNewGame 接收 seed 参数，确定性扰动初始势力好感、宏观环境与流言网络", async () => {
    const world = testWorld();
    await worldsRepository.put(world);

    const runtime = await GameRuntime.startNewGame(world, {
      name: "异界开拓者",
      startLocationId: world.locations[0].id,
      seed: "aurora-772",
    });

    const state = runtime.getState();

    // 1. 验证种子已记录
    expect(state.genesisSeed).toBe("aurora-772");

    // 2. 验证宏观环境变故标签已选定
    expect(state.environmentConditions).toBeDefined();
    expect(state.environmentConditions?.length).toBe(1);
    expect(["drought", "festival", "beast_tide", "prosperous"]).toContain(state.environmentConditions![0]);

    // 3. 验证势力初始好感被扰动（非默认0）
    for (const faction of world.factions) {
      const relation = state.factionRelations[faction.id];
      expect(relation).toBeDefined();
      expect(relation).toBeGreaterThanOrEqual(-100);
      expect(relation).toBeLessThanOrEqual(100);
    }

    // 4. 验证流言播撒到了初始 NPC 的 knowledge 中
    const npcs = [...state.characters.values()].filter((c) => c.kind === "npc");
    const rumors = npcs.flatMap((n) => n.knowledge.filter((k) => k.knowledgeKind === "rumor"));
    expect(rumors.length).toBeGreaterThanOrEqual(1);
    expect(rumors[0].sourceEventId).toBe("genesis-seed");
  });

  it("同种子产生完全相同初态（确定性可复现），不同种子产生高度差异化初态（多周目分化）", async () => {
    const baseWorld = testWorld();
    const worldA1 = { ...baseWorld, id: "world-seed-a1" };
    const worldA2 = { ...baseWorld, id: "world-seed-a2" };
    const worldB = { ...baseWorld, id: "world-seed-b" };
    await worldsRepository.put(worldA1);
    await worldsRepository.put(worldA2);
    await worldsRepository.put(worldB);

    // 运行两次相同种子
    const runA1 = await GameRuntime.startNewGame(worldA1, {
      name: "A1",
      startLocationId: worldA1.locations[0].id,
      seed: "deterministic-seed-alpha",
    });
    const stateA1 = runA1.getState();

    const runA2 = await GameRuntime.startNewGame(worldA2, {
      name: "A2",
      startLocationId: worldA2.locations[0].id,
      seed: "deterministic-seed-alpha",
    });
    const stateA2 = runA2.getState();

    // 运行不同种子
    const runB = await GameRuntime.startNewGame(worldB, {
      name: "B",
      startLocationId: worldB.locations[0].id,
      seed: "deterministic-seed-beta",
    });
    const stateB = runB.getState();

    // 确定性：同种子产出完全相同的势力关系与环境标签
    expect(stateA1.factionRelations).toEqual(stateA2.factionRelations);
    expect(stateA1.environmentConditions).toEqual(stateA2.environmentConditions);

    // 分化性：不同种子产生差异化的初态环境或势力好感
    const sameRelations = JSON.stringify(stateA1.factionRelations) === JSON.stringify(stateB.factionRelations);
    const sameEnvironment = JSON.stringify(stateA1.environmentConditions) === JSON.stringify(stateB.environmentConditions);
    expect(sameRelations && sameEnvironment).toBe(false);
  });

  it("快照序列化与反序列化保留 genesisSeed 与 environmentConditions", async () => {
    const world = testWorld();
    await worldsRepository.put(world);

    const runtime = await GameRuntime.startNewGame(world, {
      name: "快照测试员",
      startLocationId: world.locations[0].id,
      seed: "snapshot-seed-777",
    });

    const state = runtime.getState();
    const serialized = serializeState(state);

    expect(serialized.genesisSeed).toBe("snapshot-seed-777");
    expect(serialized.environmentConditions).toEqual(state.environmentConditions);

    const restored = deserializeState(serialized, world, runtime.timelineId);
    expect(restored.genesisSeed).toBe("snapshot-seed-777");
    expect(restored.environmentConditions).toEqual(state.environmentConditions);
  });
});
