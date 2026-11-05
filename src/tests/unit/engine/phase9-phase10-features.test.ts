import { describe, expect, it } from "vitest";
import { buildStatusPeriodicEvents } from "@/modules/engine/combat-events";
import { planCombatTurn, type CombatActionInput } from "@/modules/engine/combat-turn";
import { createEmptyState } from "@/modules/engine/game-state";
import { createPlayerCharacter, createNpcCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { CombatState } from "@/types/combat-session";

describe("阶段九与阶段十功能特性：战斗持续状态结算规则与叙事领域解耦", () => {
  it("buildStatusPeriodicEvents 正确识别并派生中毒持续伤害（DoT）", () => {
    const world = testWorld();
    const state = createEmptyState(world, "tl-test");
    const player = createPlayerCharacter(world, { name: "勇者" });
    player.hp = 50;
    player.maxHp = 50;
    player.statusEffects = [
      {
        effectId: "poison",
        sourceEventId: "ev-1",
        magnitude: 8,
        remainingTurns: 3,
      },
    ];
    state.characters.set(player.id, player);

    const events = buildStatusPeriodicEvents(state, player.id);
    expect(events.length).toBe(1);
    expect(events[0].type).toBe("DAMAGE_APPLIED");
    expect(events[0].payload.amount).toBe(8);
    expect(events[0].payload.damageType).toBe("poison");
    expect(events[0].payload.targetId).toBe(player.id);
  });

  it("buildStatusPeriodicEvents 正确派生再生持续治疗（HoT），且不超过最大生命值", () => {
    const world = testWorld();
    const state = createEmptyState(world, "tl-test");
    const player = createPlayerCharacter(world, { name: "勇者" });
    player.maxHp = 50;
    player.hp = 45;
    player.statusEffects = [
      {
        effectId: "regen",
        sourceEventId: "ev-2",
        magnitude: 10,
        remainingTurns: 2,
      },
    ];
    state.characters.set(player.id, player);

    const events = buildStatusPeriodicEvents(state, player.id);
    expect(events.length).toBe(1);
    expect(events[0].type).toBe("CHARACTER_HEALED");
    // 当前 45，上限 50，虽然 magnitude 10，实际恢复 5
    expect(events[0].payload.amount).toBe(5);
    expect(events[0].payload.targetId).toBe(player.id);
  });

  it("buildStatusPeriodicEvents 在持续伤害致死时派生击败事件", () => {
    const world = testWorld();
    const state = createEmptyState(world, "tl-test");
    const enemy = createNpcCharacter(world, "tl-test", { id: "enemy-1", name: "剧毒哥布林", locationId: "loc-1" });
    enemy.maxHp = 20;
    enemy.hp = 3;
    enemy.statusEffects = [
      {
        effectId: "burn",
        sourceEventId: "ev-3",
        magnitude: 6,
        remainingTurns: 1,
      },
    ];
    state.characters.set(enemy.id, enemy);

    const events = buildStatusPeriodicEvents(state, enemy.id);
    expect(events.length).toBe(2);
    expect(events[0].type).toBe("DAMAGE_APPLIED");
    expect(events[0].payload.amount).toBe(6);
    expect(events[1].type).toBe("CHARACTER_DIED");
    expect(events[1].payload.characterId).toBe(enemy.id);
  });

  it("planCombatTurn 在回合前进时自动触发敌方 DoT 结算并更新战斗状态", () => {
    const world = testWorld();
    const state = createEmptyState(world, "tl-test");
    const player = createPlayerCharacter(world, { name: "勇者" });
    player.maxHp = 50;
    player.hp = 50;
    const goblin = createNpcCharacter(world, "tl-test", { id: "goblin", name: "哥布林", locationId: "loc-1" });
    goblin.maxHp = 20;
    goblin.hp = 20;

    // 给哥布林添加灼烧状态
    goblin.statusEffects = [
      {
        effectId: "burn",
        sourceEventId: "ev-burn",
        magnitude: 5,
        remainingTurns: 2,
      },
    ];

    state.characters.set(player.id, player);
    state.characters.set(goblin.id, goblin);

    const combat: CombatState = {
      id: "combat-1",
      worldId: world.id,
      timelineId: "tl-test",
      round: 1,
      turnOrder: [player.id, goblin.id],
      currentIndex: 0,
      status: "active",
      mode: "lethal",
      commandSequence: 0,
      seed: 12345,
      startedAt: 0,
      participants: [
        { characterId: player.id, side: "party", actionPoints: 1, guarding: false, hp: 50 },
        { characterId: goblin.id, side: "enemy", actionPoints: 1, guarding: false, hp: 20 },
      ],
    };

    const dummyRandom = {
      next: () => 0.5,
      int: (min: number, _max: number) => min,
      chance: () => true,
      snapshot: () => 0,
    };

    const input: CombatActionInput = {
      actorId: player.id,
      kind: "wait",
    };

    // 玩家执行 wait，回合 advance 到哥布林，哥布林开始回合触发灼烧 DoT（扣 5 HP）
    const plan = planCombatTurn(
      state,
      combat,
      input,
      dummyRandom,
      [],
      () => undefined,
      player.id,
    );

    const burnEvents = plan.events.filter(
      (e) => e.type === "DAMAGE_APPLIED" && e.payload.damageType === "fire" && e.payload.targetId === goblin.id,
    );
    expect(burnEvents.length).toBeGreaterThanOrEqual(1);
    expect(burnEvents[0].payload.amount).toBe(5);
  });

  it("useGameNarrative 叙事领域 Composable 正确暴露响应式状态与叙事控制契约", async () => {
    const { useGameNarrative } = await import("@/app/stores/game-narrative");
    const { ref } = await import("vue");

    const narrative = useGameNarrative({
      worldId: ref("w-1"),
      timelineId: ref("tl-1"),
      world: ref(null),
      player: ref(null),
      entries: ref([]),
      revision: ref(0),
      submitting: ref(false),
      lastAction: ref(null),
      getLastEvents: () => [],
      getRuntime: () => null,
      getAiConfig: () => null,
      applySnapshot: () => {},
      refreshUsage: async () => {},
      correctRuntimeFailures: async () => {},
      landProposals: async () => [],
      maybeCreateSummary: async () => {},
    });

    expect(narrative.generating.value).toBe(false);
    expect(narrative.generationPreview.value).toBe(null);
    expect(typeof narrative.generateNarration).toBe("function");
    expect(typeof narrative.retryNarration).toBe("function");
    expect(typeof narrative.stopGeneration).toBe("function");
  });

  it("listTimelineRows 能并发加载时间线列表并提取全景快览摘要", async () => {
    const { listTimelineRows } = await import("@/modules/save/save-query");
    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    const { timelinesRepository } = await import("@/db/repositories/timelines-repository");
    const { gameStatesRepository } = await import("@/db/repositories/game-states-repository");
    const { snapshotsRepository } = await import("@/db/repositories/snapshots-repository");
    const { resetDatabase } = await import("@/tests/helpers/engine-test-utils");

    await resetDatabase();
    const world = testWorld();
    await worldsRepository.put(world);

    const tlId = "tl-summary-test";
    await timelinesRepository.put({
      id: tlId,
      worldId: world.id,
      createdAt: 1000,
      label: "探险分支",
    });

    const player = createPlayerCharacter(world, { name: "勇者" });
    player.id = "p1";
    player.hp = 80;
    player.maxHp = 100;
    player.level = 4;
    player.locationId = world.locations[0].id;

    const snapshotId = "snap-1";
    await snapshotsRepository.put({
      id: snapshotId,
      worldId: world.id,
      timelineId: tlId,
      seq: 10,
      turnCount: 5,
      rulesetVersion: 1,
      memoryIndexVersion: 1,
      checksum: "hash123",
      createdAt: 1000,
      trigger: "periodic",
      state: {
        characters: [player],
        quests: [
          { id: "q1", title: "讨伐巨龙", status: "active" } as any,
        ],
        items: [],
        locations: [],
        worldTime: 5,
        turnCount: 5,
        lastEventSeq: 10,
        rulesetVersion: 1,
        factionRelations: {},
        promises: [],
      },
    });

    await gameStatesRepository.putHead({
      id: `${world.id}:${tlId}`,
      worldId: world.id,
      timelineId: tlId,
      turnCount: 5,
      lastEventSeq: 10,
      lastSnapshotId: snapshotId,
      worldTime: 5,
      rulesetVersion: 1,
      memoryIndexVersion: 1,
      updatedAt: 1000,
    });

    const rows = await listTimelineRows(world.id);
    expect(rows.length).toBe(1);
    expect(rows[0].meta.id).toBe(tlId);
    expect(rows[0].turnCount).toBe(5);
    expect(rows[0].summary).toBeDefined();
    expect(rows[0].summary?.locationName).toBe(world.locations[0].name);
    expect(rows[0].summary?.playerLevel).toBe(4);
    expect(rows[0].summary?.playerHp).toBe(80);
    expect(rows[0].summary?.playerMaxHp).toBe(100);
    expect(rows[0].summary?.activeQuestsCount).toBe(1);
  });
});
