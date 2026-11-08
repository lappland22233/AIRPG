import { describe, it, expect, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { checkConflicts } from "@/modules/memory/conflict-checker";
import { createEmptyState, type GameState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import type { AIStoryResponse } from "@/types";

describe("M3.4: 流言商路涟漪传播与四层长期记忆审计闭环", () => {
  describe("流言商路拓扑涟漪扩散", () => {
    let runtime: GameRuntime;
    let locAId: string;
    let locBId: string;
    let locCId: string;
    let npcAId: string;
    let npcBId: string;
    let npcCId: string;

    beforeEach(async () => {
      await resetDatabase();
      const world = testWorld();

      // 构建线性拓扑：A <-> B <-> C (A 与 C 无直接连通)
      locAId = world.locations[0].id;
      locBId = world.locations[1].id;
      locCId = "loc-town-c";

      world.locations.push({
        id: locCId,
        name: "远方绿洲",
        description: "商路末端的繁华绿洲",
        type: "town",
        dangerLevel: 1,
        discoveredByDefault: true,
      });

      // 覆盖连接：A <-> B，B <-> C
      world.connections = [
        {
          id: "conn-a-b",
          fromId: locAId,
          toId: locBId,
          travelMinutes: 120,
          bidirectional: true,
        },
        {
          id: "conn-b-c",
          fromId: locBId,
          toId: locCId,
          travelMinutes: 240,
          bidirectional: true,
        },
      ];

      await worldsRepository.put(world);

      runtime = await GameRuntime.startNewGame(world, {
        name: "商路旅行者",
        startLocationId: locAId,
        startingGold: 1000,
      });

      // 在地点 A 生成持有传闻的酒馆老板
      const npcA = createNpcCharacter(world, runtime.timelineId, {
        name: "起点酒保",
        locationId: locAId,
        level: 1,
      });
      npcA.knowledge = [
        {
          factId: "rumor_dragon_hoard",
          sourceEventId: "seed-event-1",
          knowledgeKind: "rumor",
          learnedAt: 0,
        },
      ];
      await runtime.spawnCharacter(npcA);
      npcAId = npcA.id;

      // 在地点 B 生成中转站信使
      const npcB = createNpcCharacter(world, runtime.timelineId, {
        name: "中转信使",
        locationId: locBId,
        level: 1,
      });
      await runtime.spawnCharacter(npcB);
      npcBId = npcB.id;

      // 在地点 C 生成远方客栈掌柜
      const npcC = createNpcCharacter(world, runtime.timelineId, {
        name: "远方掌柜",
        locationId: locCId,
        level: 1,
      });
      await runtime.spawnCharacter(npcC);
      npcCId = npcC.id;
    });

    it("流言第一天扩散至相邻据点 B，但未波及据点 C；第二天继续波及据点 C", async () => {
      const state0 = runtime.getState();
      const npcA0 = state0.characters.get(npcAId)!;
      const npcB0 = state0.characters.get(npcBId)!;
      const npcC0 = state0.characters.get(npcCId)!;

      expect(npcA0.knowledge.some((k) => k.factId === "rumor_dragon_hoard")).toBe(true);
      expect(npcB0.knowledge.some((k) => k.factId === "rumor_dragon_hoard")).toBe(false);
      expect(npcC0.knowledge.some((k) => k.factId === "rumor_dragon_hoard")).toBe(false);

      // 时间推进 24 小时（1440 分钟，相当于第 1 个游戏日结束）
      await runtime.submit({
        type: "rest",
        actorId: runtime.getPlayer()!.id,
        parameters: { hours: 24 },
      });

      const stateDay1 = runtime.getState();
      const npcB1 = stateDay1.characters.get(npcBId)!;
      const npcC1 = stateDay1.characters.get(npcCId)!;

      // 地点 B 的 NPC 已获知该流言
      expect(npcB1.knowledge.some((k) => k.factId === "rumor_dragon_hoard")).toBe(true);
      const learnedRecordB = npcB1.knowledge.find((k) => k.factId === "rumor_dragon_hoard")!;
      expect(learnedRecordB.knowledgeKind).toBe("rumor");
      expect(learnedRecordB.learnedAt).toBeGreaterThanOrEqual(1440);

      // 地点 C 尚未获知（由于商路跳数限制，流言尚未涟漪传播到 C）
      expect(npcC1.knowledge.some((k) => k.factId === "rumor_dragon_hoard")).toBe(false);

      // 再度推进 24 小时（进入第 2 个游戏日）
      await runtime.submit({
        type: "rest",
        actorId: runtime.getPlayer()!.id,
        parameters: { hours: 24 },
      });

      const stateDay2 = runtime.getState();
      const npcC2 = stateDay2.characters.get(npcCId)!;

      // 经过第 2 天的涟漪传播，流言顺利到达商路末端地点 C
      expect(npcC2.knowledge.some((k) => k.factId === "rumor_dragon_hoard")).toBe(true);
      const learnedRecordC = npcC2.knowledge.find((k) => k.factId === "rumor_dragon_hoard")!;
      expect(learnedRecordC.knowledgeKind).toBe("rumor");
      expect(learnedRecordC.learnedAt).toBeGreaterThanOrEqual(2880);
    });
  });

  describe("四层记忆地缘与微观物理事实一致性审计", () => {
    let state: GameState;
    let playerId: string;

    function buildResponse(overrides: Partial<AIStoryResponse> = {}): AIStoryResponse {
      return {
        narration: "你环顾四周。",
        dialogue: [],
        proposedEvents: [],
        continuityNotes: [],
        ...overrides,
      } as AIStoryResponse;
    }

    beforeEach(() => {
      const world = testWorld();
      state = createEmptyState(world, "main");
      instantiateQuests(state);
      const player = createPlayerCharacter(world, { name: "审计员", startLocationId: world.locations[0].id });
      player.timelineId = state.timelineId;
      state.characters.set(player.id, player);
      playerId = player.id;
    });

    it("交战状态下的地缘冲突审计：处于 activeWars 时叙述声称双方结盟修好被拦截", () => {
      const facA = state.world.factions[0];
      const facB = state.world.factions[1];

      state.activeWars = [
        { factionAId: facA.id, factionBId: facB.id, declaredAt: 100 },
      ];

      // 声称和平共处/友好结盟
      const falsePeace = buildResponse({
        narration: `大陆局势一片大好，${facA.name}与${facB.name}已经达成停战和解，双方和平共处。`,
      });
      const report = checkConflicts(falsePeace, state);
      expect(report.ok).toBe(false);
      expect(report.conflicts.some((c) => c.kind === "geopolitical_conflict")).toBe(true);
      expect(report.conflicts[0].action).toBe("revise");

      // 叙述如实反映战争，不触发冲突
      const trueWar = buildResponse({
        narration: `${facA.name}与${facB.name}的战火蔓延至边境，双方正发生惨烈厮杀。`,
      });
      const trueReport = checkConflicts(trueWar, state);
      expect(trueReport.ok).toBe(true);
    });

    it("城镇封锁状态下的微观环境审计：地点处于 quarantined 状态时声称城门大开自由出入被拦截", () => {
      const currentLocId = state.characters.get(playerId)!.locationId;
      const rt = state.locationRuntime.get(currentLocId)!;
      rt.status = "quarantined";

      // 幻觉声称城门大开通行无阻
      const falseOpen = buildResponse({
        narration: "虽然传闻纷纷，但实际上城门大开，客商自由出入，没有任何异常。",
      });
      const report = checkConflicts(falseOpen, state);
      expect(report.ok).toBe(false);
      expect(report.conflicts.some((c) => c.kind === "location_state_conflict")).toBe(true);
      expect(report.conflicts[0].action).toBe("revise");

      // 真实描写封锁戒严状态
      const trueQuarantine = buildResponse({
        narration: "重兵封锁了出入口，全城戒严，任何人未经许可均不得擅自进出。",
      });
      const trueReport = checkConflicts(trueQuarantine, state);
      expect(trueReport.ok).toBe(true);
    });
  });
});
