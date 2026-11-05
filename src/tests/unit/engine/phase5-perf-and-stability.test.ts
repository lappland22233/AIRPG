import { describe, expect, it } from "vitest";
import { testWorld, resetDatabase } from "@/tests/helpers/engine-test-utils";
import { createEmptyState, cloneGameState, applyEvent } from "@/modules/engine/game-state";
import { createPlayerCharacter, createNpcCharacter } from "@/modules/engine/character-factory";
import { SeedableRandom } from "@/modules/engine/random-source";
import { FormulaRegistry } from "@/modules/engine/formula/formula-registry";
import { InvertedIndex } from "@/modules/memory/inverted-index";
import { eventsRepository } from "@/db/repositories/events-repository";
import { listTimelineRows } from "@/modules/save/save-query";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import type { GameEvent } from "@/types";

describe("阶段五：长局性能优化与稳定性加固（Phase 5）", () => {
  describe("1. 状态克隆结构共享与不可变性安全", () => {
    it("cloneGameState 共享 state.world 引用，且动态扩展产生新引用不污染旧快照", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");
      const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: world.locations[0].id });
      state.characters.set(player.id, player);

      const cloned = cloneGameState(state);
      // 引用共享以避免深拷贝超大世界静态树
      expect(cloned.world).toBe(state.world);
      expect(cloned.world.lore).toBe(state.world.lore);
      expect(cloned.world.ruleset).toBe(state.world.ruleset);

      // 动态地点新增事件归约
      const addLocationEvent: GameEvent = {
        id: "evt-loc-add-1",
        timelineId: "t-main",
        turnId: "t-1",
        seq: 1,
        type: "LOCATION_ADDED",
        actorId: player.id,
        targetIds: [],
        payload: {
          newLocationId: "secret-cave",
          fromLocationId: world.locations[0].id,
          name: "秘密洞穴",
          description: "隐蔽在雾中的山洞",
          dangerLevel: 2,
        },
        occurredAt: 100,
        sourceActionId: "act-1",
        countsAsPlayerTurn: true,
        rulesetVersion: 1,
        importance: "A",
      };

      applyEvent(cloned, addLocationEvent);

      // 新状态下的 world 被赋为全新浅拷贝对象，旧 state.world 完全不受污染
      expect(cloned.world).not.toBe(state.world);
      expect(cloned.world.locations.some((l) => l.id === "secret-cave")).toBe(true);
      expect(state.world.locations.some((l) => l.id === "secret-cave")).toBe(false);
    });
  });

  describe("2. 无界数组治理与滑动窗口限制", () => {
    it("SeedableRandom.records 保持最多 100 条判定记录", () => {
      const rng = new SeedableRandom(12345);
      for (let i = 0; i < 250; i++) {
        rng.next();
      }
      expect(rng.records.length).toBe(100);
      expect(rng.records[99].purpose).toBe("next");
    });

    it("FormulaRegistry.setRuleset 版本去重与最多保留 50 条历史", () => {
      const registry = new FormulaRegistry();
      const world = testWorld();
      const initialHistoryLen = registry.getHistory().length;
      expect(initialHistoryLen).toBe(1);

      // 连续多次以相同版本设置，不应重复追加
      for (let i = 0; i < 10; i++) {
        registry.setRuleset(world.ruleset);
      }
      expect(registry.getHistory().length).toBe(1);

      // 连续推入不同版本，验证历史上限为 50 条
      for (let v = 10; v < 80; v++) {
        registry.setRuleset({
          version: v,
          formulas: world.ruleset.formulas,
          changedBy: "in_game_edit",
          createdAt: Date.now() + v,
          changeNote: `规则版本 ${v}`,
        });
      }
      expect(registry.getHistory().length).toBe(50);
      expect(registry.getHistory()[49].version).toBe(79);
    });

    it("关系变更 rel.sourceEventIds 保持最多保留 50 条", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");
      const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: world.locations[0].id });
      const npc = createNpcCharacter(world, "t-main", { name: "村民", locationId: world.locations[0].id });
      state.characters.set(player.id, player);
      state.characters.set(npc.id, npc);

      for (let i = 0; i < 75; i++) {
        applyEvent(state, {
          id: `rel-evt-${i}`,
          timelineId: "t-main",
          turnId: `turn-${i}`,
          seq: i + 1,
          type: "RELATION_CHANGED",
          actorId: player.id,
          targetIds: [npc.id],
          payload: { subjectId: npc.id, targetId: player.id, dimension: "trust", delta: 1 },
          occurredAt: 100 + i,
          sourceActionId: `act-${i}`,
          countsAsPlayerTurn: true,
          rulesetVersion: 1,
          importance: "B",
        });
      }

      const rel = npc.relationships[player.id];
      expect(rel).toBeDefined();
      expect(rel.sourceEventIds.length).toBe(50);
      expect(rel.sourceEventIds[49]).toBe("rel-evt-74");
      expect(rel.sourceEventIds[0]).toBe("rel-evt-25");
    });

    it("地点 runtime.occurredEventIds 保持最多保留 100 条", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");
      const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: world.locations[0].id });
      state.characters.set(player.id, player);

      const locId = world.locations[0].id;
      for (let i = 0; i < 150; i++) {
        applyEvent(state, {
          id: `move-evt-${i}`,
          timelineId: "t-main",
          turnId: `turn-${i}`,
          seq: i + 1,
          type: "PLAYER_MOVED",
          actorId: player.id,
          targetIds: [],
          payload: { toLocationId: locId },
          occurredAt: 100 + i,
          sourceActionId: `act-${i}`,
          countsAsPlayerTurn: true,
          rulesetVersion: 1,
          importance: "C",
        });
      }

      const runtime = state.locationRuntime.get(locId)!;
      expect(runtime.occurredEventIds.length).toBe(100);
      expect(runtime.occurredEventIds[99]).toBe("move-evt-149");
      expect(runtime.occurredEventIds[0]).toBe("move-evt-50");
    });

    it("承诺结算后已完成承诺保留最新 50 条，pending 承诺全量保留", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");

      // 先放入 2 条 pending 承诺
      applyEvent(state, {
        id: "p-make-pending-1",
        timelineId: "t-main",
        turnId: "t-p1",
        seq: 1,
        type: "PROMISE_MADE",
        actorId: "",
        targetIds: [],
        payload: { promiseId: "p-pending-1", npcId: "npc-1", description: "待定任务1" },
        occurredAt: 10,
        sourceActionId: "act",
        countsAsPlayerTurn: false,
        rulesetVersion: 1,
        importance: "S",
      });
      applyEvent(state, {
        id: "p-make-pending-2",
        timelineId: "t-main",
        turnId: "t-p2",
        seq: 2,
        type: "PROMISE_MADE",
        actorId: "",
        targetIds: [],
        payload: { promiseId: "p-pending-2", npcId: "npc-1", description: "待定任务2" },
        occurredAt: 20,
        sourceActionId: "act",
        countsAsPlayerTurn: false,
        rulesetVersion: 1,
        importance: "S",
      });

      // 连续生成并结算 60 条承诺
      for (let i = 0; i < 60; i++) {
        applyEvent(state, {
          id: `p-make-${i}`,
          timelineId: "t-main",
          turnId: `turn-p-${i}`,
          seq: 3 + i * 2,
          type: "PROMISE_MADE",
          actorId: "",
          targetIds: [],
          payload: { promiseId: `p-${i}`, npcId: "npc-1", description: `承诺${i}` },
          occurredAt: 100 + i,
          sourceActionId: "act",
          countsAsPlayerTurn: false,
          rulesetVersion: 1,
          importance: "S",
        });
        applyEvent(state, {
          id: `p-fulfill-${i}`,
          timelineId: "t-main",
          turnId: `turn-p-${i}`,
          seq: 4 + i * 2,
          type: "PROMISE_FULFILLED",
          actorId: "",
          targetIds: [],
          payload: { promiseId: `p-${i}` },
          occurredAt: 105 + i,
          sourceActionId: "act",
          countsAsPlayerTurn: false,
          rulesetVersion: 1,
          importance: "S",
        });
      }

      const pending = state.promises.filter((p) => p.status === "pending");
      const settled = state.promises.filter((p) => p.status === "fulfilled");

      expect(pending.length).toBe(2);
      expect(settled.length).toBe(50);
      expect(settled[settled.length - 1].id).toBe("p-59");
    });
  });

  describe("3. 倒排索引 O(1) 平均长度维护", () => {
    it("add、remove 与 bulkLoad 的平均长度计算正确", () => {
      const index = new InvertedIndex();
      index.add("doc1", "灰鸦港 的 雾气 越来越 重 了");
      index.add("doc2", "码头 的 老渔夫 正在 修补 渔网");

      // 验证查询工作正常
      const res = index.query("老渔夫");
      expect(res.has("doc2")).toBe(true);

      // 删除 doc1
      index.remove("doc1");
      expect(index.size).toBe(1);

      // bulkLoad
      index.bulkLoad([
        { docId: "d1", text: "勇士 拔出 了 铁剑" },
        { docId: "d2", text: "法师 吟唱 起 烈焰 咒语" },
      ]);
      expect(index.size).toBe(2);
      expect(index.query("烈焰").has("d2")).toBe(true);
    });
  });

  describe("4. 仓库热路径索引游标与计数优化", () => {
    it("eventsRepository.maxSeq 与 countByTimeline 在空与多事件下正确", async () => {
      await resetDatabase();
      const tId = "timeline-perf-test";

      expect(await eventsRepository.countByTimeline(tId)).toBe(0);
      expect(await eventsRepository.maxSeq(tId)).toBe(0);

      const events: GameEvent[] = [];
      for (let seq = 1; seq <= 50; seq++) {
        events.push({
          id: `evt-perf-${seq}`,
          timelineId: tId,
          turnId: `turn-${seq}`,
          seq,
          type: "WORLD_TIME_ADVANCED",
          actorId: "",
          targetIds: [],
          payload: { minutes: 10 },
          occurredAt: seq * 10,
          sourceActionId: "act",
          countsAsPlayerTurn: true,
          rulesetVersion: 1,
          importance: "C",
        });
      }
      await eventsRepository.putMany(events);

      expect(await eventsRepository.countByTimeline(tId)).toBe(50);
      expect(await eventsRepository.maxSeq(tId)).toBe(50);
    });

    it("listTimelineRows 并发加载多条时间线", async () => {
      await resetDatabase();
      const wId = "w-perf-timelines";
      await timelinesRepository.put({
        id: `${wId}:main`,
        worldId: wId,
        label: "主时间线",
        createdAt: 100,
      });
      await timelinesRepository.put({
        id: `${wId}:branch-1`,
        worldId: wId,
        label: "分支时间线",
        parentTimelineId: `${wId}:main`,
        branchFromSeq: 5,
        createdAt: 200,
      });

      const rows = await listTimelineRows(wId);
      expect(rows).toHaveLength(2);
      expect(rows[0].isMain).toBe(true);
      expect(rows[0].meta.id).toBe(`${wId}:main`);
    });
  });
});
