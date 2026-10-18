/**
 * 初始队友设定：名册字段（个性提示词 / 初始关系 / 初始队友）→ 开局落地 → 提示词与校验。
 * 覆盖：工厂写入初始关系并钳制、startNewGame 依名册入队且重放一致、
 * 个性提示词进入提示词、世界校验对超长提示词与越界关系的处理。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { createEmptyState } from "@/modules/engine/game-state";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { buildStateSceneText } from "@/modules/ai/prompt-builder";
import { validateWorld } from "@/modules/world";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
let homeId: string;

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
  homeId = world.locations[0].id;
});

describe("初始队友与初始关系", () => {
  it("工厂：初始关系写入角色快照并钳制到 ±100", () => {
    const npc = createNpcCharacter(world, "main", {
      id: "npc-ally",
      name: "同行者",
      locationId: homeId,
      initialRelationship: { towardsId: "player-1", trust: 30, hostility: -5, respect: 12, favorability: 999 },
    });
    const rel = npc.relationships["player-1"];
    expect(rel).toBeDefined();
    expect(rel.dimensions.trust).toBe(30);
    expect(rel.dimensions.hostility).toBe(-5);
    expect(rel.dimensions.respect).toBe(12);
    expect(rel.favorability).toBe(100); // 钳制
  });

  it("开局：名册里勾了 isCompanion 的角色直接入队，未勾的不入队；重载后一致", async () => {
    const rosterWorld: WorldDefinition = {
      ...world,
      npcs: [
        {
          id: "npc-ally",
          name: "阿岚",
          description: "被捡回来的猫娘",
          locationId: homeId,
          level: 3,
          personality: "说话简短、爱用比喻；对陌生人有戒心。",
          initialRelationship: { trust: 25, hostility: 0, respect: 8, favorability: 15 },
          isCompanion: true,
        },
        {
          id: "npc-other",
          name: "路人",
          description: "市场里的摊主",
          locationId: homeId,
          personality: "话密、爱打听消息。",
        },
      ],
    };
    // load() 会从 worlds 仓库读取世界定义，因此先落库（与真实流程一致）
    await worldsRepository.put(rosterWorld);
    const runtime = await GameRuntime.startNewGame(rosterWorld, { name: "旅者", startLocationId: homeId, startingGold: 0 });

    expect(runtime.getState().party).toEqual(["npc-ally"]);
    const ally = runtime.getState().characters.get("npc-ally")!;
    expect(ally.relationships[runtime.getPlayer()!.id]?.dimensions.trust).toBe(25);
    expect(ally.relationships[runtime.getPlayer()!.id]?.favorability).toBe(15);
    // 未勾选的角色：存在但不在队伍，也没有关系初值
    expect(runtime.getState().characters.has("npc-other")).toBe(true);
    expect(runtime.getState().characters.get("npc-other")!.relationships[runtime.getPlayer()!.id]).toBeUndefined();

    const reloaded = await GameRuntime.load(rosterWorld.id, runtime.timelineId);
    expect(reloaded!.getState().party).toEqual(["npc-ally"]);
    expect(reloaded!.getState().characters.get("npc-ally")!.relationships[runtime.getPlayer()!.id]?.dimensions.trust).toBe(25);
  });

  it("提示词：名册个性进入【在场角色】，队伍成员的个性进入【队伍】", async () => {
    const sceneWorld: WorldDefinition = {
      ...world,
      npcs: [{ id: "npc-ally", name: "阿岚", description: "被捡回的猫娘", locationId: homeId, personality: "对陌生人先试探，被善待后笨拙回报。" }],
    };
    const state = createEmptyState(sceneWorld, "main");
    const runtime = await GameRuntime.startNewGame(sceneWorld, { name: "旅者", startLocationId: homeId, startingGold: 0 });
    const text = buildStateSceneText({ ...state, ...runtime.getState() });
    expect(text).toMatch(/【在场角色】/);
    expect(text).toMatch(/个性：对陌生人先试探/);
    // 把队友也放进队伍，验证【队伍】段带个性
    runtime.getState().party = ["npc-ally"];
    const withParty = buildStateSceneText(runtime.getState());
    expect(withParty).toMatch(/【队伍】/);
    expect(withParty).toMatch(/个性：对陌生人先试探/);
  });

  it("世界校验：个性提示词过长只警告；初始关系越界是错误；初始队友过多给出建议", () => {
    const long = validateWorld({
      ...world,
      npcs: [{ id: "npc-a", name: "甲", description: "", locationId: homeId, personality: "字".repeat(201) }],
    });
    expect(long.errors).toHaveLength(0);
    expect(long.warnings.some((w) => /个性提示词过长/.test(w.message))).toBe(true);

    const bad = validateWorld({
      ...world,
      npcs: [{ id: "npc-b", name: "乙", description: "", locationId: homeId, initialRelationship: { trust: 999 } }],
    });
    expect(bad.errors.some((e) => /初始关系必须在 -100\.\.100/.test(e.message))).toBe(true);

    const many = validateWorld({
      ...world,
      npcs: Array.from({ length: 7 }, (_, i) => ({
        id: `npc-c${i}`,
        name: `同伴${i}`,
        description: "",
        locationId: homeId,
        isCompanion: true,
      })),
    });
    expect(many.warnings.some((w) => /初始队友 7 人超过建议上限/.test(w.message))).toBe(true);
  });
});
