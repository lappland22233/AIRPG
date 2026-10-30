import { beforeEach, describe, expect, it } from "vitest";
import { SeedableRandom } from "@/modules/engine/random-source";
import { planCombatAiAction } from "@/modules/engine/combat-ai";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { CombatState } from "@/types/combat-session";
import type { WorldDefinition, NpcDefinition } from "@/types";

describe("Phase 4 战斗深度与社交意愿机制集成测试", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  describe("自动角色战斗 AI 战术策略 (Combat AI Tactics)", () => {
    it("低血量（<=40%）时自动优先使用背包中的治疗药品", async () => {
      const world = testWorld();
      world.items.push({
        id: "healing-salve",
        name: "特效疗伤药",
        category: "药品",
        description: "恢复生命",
        rarity: "common",
        weight: 0.2,
        maxStack: 20,
        currencyId: "gold",
        consumable: true,
        tradeable: true,
        droppable: true,
        unique: false,
        useEffects: [{ kind: "heal", amount: 50 }],
      });
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;
      const enemy = [...state.characters.values()].find((c) => c.kind === "npc")!;
      const enemyId = enemy.id;

      enemy.hp = 30; // 30 / 100 <= 0.40
      enemy.maxHp = 100;
      enemy.inventory.push({ itemId: "healing-salve", quantity: 2 });

      const combat: CombatState = {
        commandSequence: 0,
        seed: 1,
        startedAt: 1000,
        id: "combat-1",
        worldId: world.id,
        timelineId: runtime.timelineId,
        status: "active",
        round: 1,
        currentIndex: 0,
        turnOrder: [enemyId, player.id],
        participants: [
          { characterId: enemyId, side: "enemy", actionPoints: 1, hp: 30, },
          { characterId: player.id, side: "party", actionPoints: 1, hp: 100, },
        ],
      };

      const action = planCombatAiAction(state, combat, enemyId, new SeedableRandom(42));
      expect(action).toEqual({
        actorId: enemyId,
        kind: "item",
        itemId: "healing-salve",
      });
    });

    it("自身或队友负伤（<=50%）时，优先施放治疗技能", async () => {
      const world = testWorld();
      world.skills.push({
        id: "heal-spell",
        name: "初级圣光术",
        description: "为目标恢复生命值",
        type: "active",
        target: "ally",
        maxLevel: 5,
        cost: { resource: "mp", amount: 10 },
        effects: [{ kind: "heal", amount: 35 }],
      });
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;

      const healer = [...state.characters.values()].find((c) => c.kind === "npc")!;
      const enemyHealer = healer.id;
      healer.mp = 50;
      healer.maxMp = 50;
      healer.skills.push({ skillId: "heal-spell", level: 1, cooldownUntilAction: 0 });

      // 队友负伤
      const enemyTank = "npc-tank";
      state.characters.set(enemyTank, {
        ...healer,
        id: enemyTank,
        name: "重装卫兵",
        hp: 20, // 20 / 100 <= 0.50
        
      });

      const combat: CombatState = {
        commandSequence: 0,
        seed: 1,
        startedAt: 1000,
        id: "combat-2",
        worldId: world.id,
        timelineId: runtime.timelineId,
        status: "active",
        round: 1,
        currentIndex: 0,
        turnOrder: [enemyHealer, enemyTank, player.id],
        participants: [
          { characterId: enemyHealer, side: "enemy", actionPoints: 1, hp: 100, },
          { characterId: enemyTank, side: "enemy", actionPoints: 1, hp: 20, },
          { characterId: player.id, side: "party", actionPoints: 1, hp: 100, },
        ],
      };

      const action = planCombatAiAction(state, combat, enemyHealer, new SeedableRandom(42));
      expect(action).toEqual({
        actorId: enemyHealer,
        kind: "skill",
        skillId: "heal-spell",
        targetId: enemyTank,
      });
    });

    it("拥有可用进攻技能时，优先施放攻击技能压制目标", async () => {
      const world = testWorld();
      world.skills.push({
        id: "fireball",
        name: "火球术",
        description: "造成火焰伤害",
        type: "active",
        target: "enemy",
        maxLevel: 3,
        cost: { resource: "mp", amount: 15 },
        damageMultiplier: "1.8",
        effects: [{ kind: "damage", amount: 25 }],
      });
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;

      const mage = [...state.characters.values()].find((c) => c.kind === "npc")!;
      const enemyMage = mage.id;
      mage.mp = 40;
      mage.maxMp = 50;
      mage.skills.push({ skillId: "fireball", level: 1, cooldownUntilAction: 0 });

      const combat: CombatState = {
        commandSequence: 0,
        seed: 1,
        startedAt: 1000,
        id: "combat-3",
        worldId: world.id,
        timelineId: runtime.timelineId,
        status: "active",
        round: 1,
        currentIndex: 0,
        turnOrder: [enemyMage, player.id],
        participants: [
          { characterId: enemyMage, side: "enemy", actionPoints: 1, hp: 100, },
          { characterId: player.id, side: "party", actionPoints: 1, hp: 80, },
        ],
      };

      const action = planCombatAiAction(state, combat, enemyMage, new SeedableRandom(42));
      expect(action).toEqual({
        actorId: enemyMage,
        kind: "skill",
        skillId: "fireball",
        targetId: player.id,
      });
    });

    it("处于残血危机（<=25%）且无药剂技能时，采取防御姿态（defend）减伤", async () => {
      const world = testWorld();
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;

      const enemy = [...state.characters.values()].find((c) => c.kind === "npc")!;
      const enemyId = enemy.id;
      enemy.hp = 18; // 18 / 100 <= 0.25
      enemy.maxHp = 100;
      enemy.inventory = [];
      enemy.skills = [];

      const combat: CombatState = {
        commandSequence: 0,
        seed: 1,
        startedAt: 1000,
        id: "combat-4",
        worldId: world.id,
        timelineId: runtime.timelineId,
        status: "active",
        round: 1,
        currentIndex: 0,
        turnOrder: [enemyId, player.id],
        participants: [
          { characterId: enemyId, side: "enemy", actionPoints: 1, hp: 18, guarding: false },
          { characterId: player.id, side: "party", actionPoints: 1, hp: 100, },
        ],
      };

      const action = planCombatAiAction(state, combat, enemyId, new SeedableRandom(42));
      expect(action).toEqual({
        actorId: enemyId,
        kind: "defend",
      });
    });

    it("面对多名敌方时，自动优先打击未防御的目标避免被减伤格挡", async () => {
      const world = testWorld();
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;

      const enemy = [...state.characters.values()].find((c) => c.kind === "npc")!;
      const enemyId = enemy.id;
      enemy.hp = 90;
      enemy.maxHp = 100;
      enemy.skills = [];

      // 玩家防守
      player.hp = 30;

      // 玩家队友未防守
      const playerAlly = "ally-char";
      state.characters.set(playerAlly, {
        ...player,
        id: playerAlly,
        name: "同行旅伴",
        hp: 40,
        
      });

      const combat: CombatState = {
        commandSequence: 0,
        seed: 1,
        startedAt: 1000,
        id: "combat-5",
        worldId: world.id,
        timelineId: runtime.timelineId,
        status: "active",
        round: 1,
        currentIndex: 0,
        turnOrder: [enemyId, player.id, playerAlly],
        participants: [
          { characterId: enemyId, side: "enemy", actionPoints: 1, hp: 90, },
          { characterId: player.id, side: "party", actionPoints: 1, hp: 30, guarding: true },
          { characterId: playerAlly, side: "party", actionPoints: 1, hp: 40, guarding: false },
        ],
      };

      const action = planCombatAiAction(state, combat, enemyId, new SeedableRandom(42));
      expect(action).toEqual({
        actorId: enemyId,
        kind: "attack",
        targetId: playerAlly,
      });
    });
  });

  describe("招募队友意愿与好感度门禁 (Recruitment Willingness & Gates)", () => {
    function createWorldWithNpc(customNpc?: Partial<NpcDefinition>): WorldDefinition {
      const world = testWorld();
      world.npcs = world.npcs ?? [];
      world.npcs.push({
        id: "npc-mercenary",
        name: "雇佣兵雷恩",
        description: "冷酷的佣兵剑士",
        locationId: world.locations[0].id,
        level: 3,
        ...customNpc,
      });
      return world;
    }

    it("NPC 对玩家心存敌意（hostility > 20）时，招募直接被拒绝", async () => {
      const world = createWorldWithNpc();
      const runtime = await startTemplateWorld(world);
      const player = runtime.getPlayer()!;
      const npc = runtime.getState().characters.get("npc-mercenary")!;

      // 注入敌意
      npc.relationships[player.id] = {
        dimensions: { trust: 0, hostility: 45, respect: 0, affection: 0 },
        updatedAt: 0,
        sourceEventIds: [],
      };

      await expect(
        runtime.submit({
          type: "recruit_companion",
          actorId: player.id,
          parameters: { characterId: "npc-mercenary" },
        }),
      ).rejects.toThrow(/对你心存敌意/);
    });

    it("NPC 配置了 minFavorability（如 20）且好感度不足时，招募被拒绝并给出原因", async () => {
      const world = createWorldWithNpc({
        recruitment: {
          minFavorability: 20,
          rejectionMessage: "雷恩抱臂摇头：「我们还没熟到能把后背交给对方。」",
        },
      });
      const runtime = await startTemplateWorld(world);
      const player = runtime.getPlayer()!;
      const npc = runtime.getState().characters.get("npc-mercenary")!;
      npc.relationships[player.id] = {
        dimensions: { trust: 5, hostility: 0, respect: 0, affection: 0 },
        favorability: 5, // 5 < 20
        updatedAt: 0,
        sourceEventIds: [],
      };

      await expect(
        runtime.submit({
          type: "recruit_companion",
          actorId: player.id,
          parameters: { characterId: "npc-mercenary" },
        }),
      ).rejects.toThrow("雷恩抱臂摇头：「我们还没熟到能把后背交给对方。」");
    });

    it("好感度未达标但尝试说服（persuade: true）且玩家声望高或等级领先时，成功破格说服入队", async () => {
      const world = createWorldWithNpc({
        recruitment: { minFavorability: 30 },
      });
      const runtime = await startTemplateWorld(world);
      const player = runtime.getPlayer()!;
      const npc = runtime.getState().characters.get("npc-mercenary")!;

      player.level = 6; // 领先 3 级 (target level = 3)
      npc.relationships[player.id] = {
        dimensions: { trust: 10, hostility: 0, respect: 20, affection: 0 }, // respect >= 15
        favorability: 10, // 未达到 30
        updatedAt: 0,
        sourceEventIds: [],
      };

      const result = await runtime.submit({
        type: "recruit_companion",
        actorId: player.id,
        parameters: { characterId: "npc-mercenary", persuade: true },
      });

      expect(result.events.some((e) => e.type === "COMPANION_RECRUITED")).toBe(true);
      expect(runtime.getState().party).toContain("npc-mercenary");
    });

    it("好感度不足且玩家无等级/声望优势时，说服失败并拒绝加入", async () => {
      const world = createWorldWithNpc({
        recruitment: { minFavorability: 25 },
      });
      const runtime = await startTemplateWorld(world);
      const player = runtime.getPlayer()!;
      const npc = runtime.getState().characters.get("npc-mercenary")!;

      player.level = 2; // 无等级优势
      npc.relationships[player.id] = {
        dimensions: { trust: 0, hostility: 0, respect: 5, affection: 0 }, // respect < 15
        favorability: 5, // 未达标
        updatedAt: 0,
        sourceEventIds: [],
      };

      await expect(
        runtime.submit({
          type: "recruit_companion",
          actorId: player.id,
          parameters: { characterId: "npc-mercenary", persuade: true },
        }),
      ).rejects.toThrow(/未能奏效/);
    });

    it("招募成功后触发 COMPANION_RECRUITED，并自动增进信任与好感度", async () => {
      const world = createWorldWithNpc({
        recruitment: { minFavorability: 10 },
      });
      const runtime = await startTemplateWorld(world);
      const player = runtime.getPlayer()!;
      const npc = runtime.getState().characters.get("npc-mercenary")!;
      npc.relationships[player.id] = {
        dimensions: { trust: 10, hostility: 0, respect: 0, affection: 0 },
        favorability: 15,
        updatedAt: 0,
        sourceEventIds: [],
      };

      const result = await runtime.submit({
        type: "recruit_companion",
        actorId: player.id,
        parameters: { characterId: "npc-mercenary" },
      });

      expect(result.events.some((e) => e.type === "COMPANION_RECRUITED")).toBe(true);
      expect(result.events.some((e) => e.type === "RELATION_CHANGED")).toBe(true);
      expect(result.events.some((e) => e.type === "FAVORABILITY_CHANGED")).toBe(true);

      const relAfter = runtime.getState().characters.get("npc-mercenary")!.relationships[player.id];
      expect(relAfter.dimensions.trust).toBe(12); // 10 + RECRUIT_TRUST_GAIN(2)
      expect(relAfter.favorability).toBe(20); // 15 + 5
    });
  });
});
