import { describe, it, expect, beforeEach } from "vitest";
import { ActionRejectedError, GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import {
  classifyProposalTier,
  PROPOSAL_PERMISSION_TIERS,
  verifyProposalEvent,
} from "@/modules/engine/proposal-verifier";
import type { ProposedEvent } from "@/types";

describe("M2.4: 4 级提议分级与 prepareProposals 预演事务加固", () => {
  let runtime: GameRuntime;
  let playerId: string;
  let goldId: string;
  let startLocId: string;

  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    startLocId = world.locations[0].id;
    await worldsRepository.put(world);

    runtime = await GameRuntime.startNewGame(world, {
      name: "事务测试员",
      startLocationId: startLocId,
      startingGold: 100,
    });
    playerId = runtime.getPlayer()!.id;
    goldId = world.currencies[0].id;
  });

  describe("4 级权限分级映射与字典权威判定", () => {
    it("包含 auto / conditional / confirm / restricted 四级权限权威字典", () => {
      expect(PROPOSAL_PERMISSION_TIERS).toEqual(["auto", "conditional", "confirm", "restricted"]);
    });

    it("classifyProposalTier 正确判定各类型事件的权限层级", () => {
      // auto: 对话等环境事件
      expect(
        classifyProposalTier({
          type: "CHARACTER_TALKED",
          payload: { characterId: playerId, topic: "闲聊" },
          reason: "测试",
          importance: "C",
        }),
      ).toBe("auto");

      // conditional: 物品/金币变动
      expect(
        classifyProposalTier({
          type: "GOLD_CHANGED",
          payload: { currencyId: goldId, delta: 10 },
          reason: "测试",
          importance: "B",
        }),
      ).toBe("conditional");

      // confirm: 任务动态生成、关键关系重大改变
      expect(
        classifyProposalTier({
          type: "QUEST_ADDED",
          payload: { questId: "new-quest", title: "救援" },
          reason: "测试",
          importance: "A",
        }),
      ).toBe("confirm");

      // restricted: 角色死亡、规则变更、战斗开始、结局触发
      expect(
        classifyProposalTier({
          type: "CHARACTER_DIED",
          payload: { characterId: playerId, cause: "致命重创" },
          reason: "测试",
          importance: "S",
        }),
      ).toBe("restricted");

      expect(
        classifyProposalTier({
          type: "RULESET_CHANGED",
          payload: { fromVersion: 1, toVersion: 2, changedBy: "ai", diffSummary: "作弊" },
          reason: "测试",
          importance: "S",
        }),
      ).toBe("restricted");

      expect(
        classifyProposalTier({
          type: "ENDING_TRIGGERED",
          payload: { endingId: "ending-1" },
          reason: "测试",
          importance: "S",
        }),
      ).toBe("restricted");
    });
  });

  describe("verifyProposalEvent 对受限级别 (restricted) 的硬拦截", () => {
    it("AI 提议 restricted 级别事件时，一律被校验器直接拒绝", () => {
      const state = runtime.getState();

      const diedEvent: ProposedEvent = {
        type: "CHARACTER_DIED",
        actorId: playerId,
        payload: { characterId: playerId, cause: "突发猝死" },
        reason: "恶性事件",
        importance: "S",
      };
      const diedResult = verifyProposalEvent(diedEvent, state);
      expect(diedResult.ok).toBe(false);
      expect(!diedResult.ok && diedResult.reason).toContain("受限级别（restricted）");

      const rulesetEvent: ProposedEvent = {
        type: "RULESET_CHANGED",
        actorId: playerId,
        payload: { fromVersion: 1, toVersion: 2, changedBy: "ai", diffSummary: "篡改" },
        reason: "恶性篡改",
        importance: "S",
      };
      const rulesetResult = verifyProposalEvent(rulesetEvent, state);
      expect(rulesetResult.ok).toBe(false);

      const endingEvent: ProposedEvent = {
        type: "ENDING_TRIGGERED",
        actorId: playerId,
        payload: { endingId: "ending-1" },
        reason: "强行结案",
        importance: "S",
      };
      const endingResult = verifyProposalEvent(endingEvent, state);
      expect(endingResult.ok).toBe(false);
      expect(!endingResult.ok && endingResult.reason).toContain("受限级别（restricted）");
    });
  });

  describe("prepareProposals 事务预演与原子一致性", () => {
    it("合法的 auto / conditional 提议能够成功预演，且不污染当前权威状态", () => {
      const seqBefore = runtime.getState().lastEventSeq;
      const goldBefore = runtime.getPlayer()!.currencies[goldId] ?? 0;

      const events: ProposedEvent[] = [
        {
          type: "CHARACTER_TALKED",
          actorId: playerId,
          payload: { characterId: playerId, topic: "打招呼" },
          reason: "友好对话",
          importance: "C",
        },
        {
          type: "GOLD_CHANGED",
          actorId: playerId,
          payload: { currencyId: goldId, delta: 25 },
          reason: "拾取散落钱币",
          importance: "B",
        },
      ];

      const prepared = runtime.prepareProposals({
        actionId: "ai-prop-test-1",
        turnId: "turn-1",
        events,
        expectedSeq: seqBefore,
      });

      expect(prepared.id).toBeDefined();
      expect(prepared.baseSeq).toBe(seqBefore);
      // 权威状态绝对未改变
      expect(runtime.getState().lastEventSeq).toBe(seqBefore);
      expect(runtime.getPlayer()!.currencies[goldId] ?? 0).toBe(goldBefore);

      // 但预演草稿内的数据已反映试算结果
      const draftPlayer = prepared.state.characters.get(playerId)!;
      expect(draftPlayer.currencies[goldId]).toBe(goldBefore + 25);
    });

    it("prepareProposals 拦截 restricted 与 confirm 级别提议进入自动预演", () => {
      const seqBefore = runtime.getState().lastEventSeq;

      // restricted 拦截
      expect(() =>
        runtime.prepareProposals({
          actionId: "ai-prop-restricted",
          turnId: "turn-1",
          events: [
            {
              type: "CHARACTER_DIED",
              actorId: playerId,
              payload: { characterId: playerId, cause: "猝死" },
              reason: "非法提议",
              importance: "S",
            },
          ],
        }),
      ).toThrow("受限级别（restricted）");

      // confirm 拦截（必须通过玩家待确认队列，不能直接进自动预演批次）
      expect(() =>
        runtime.prepareProposals({
          actionId: "ai-prop-confirm",
          turnId: "turn-1",
          events: [
            {
              type: "QUEST_ADDED",
              actorId: playerId,
              payload: { questId: "quest-unconfirmed", title: "重大悬赏" },
              reason: "重大任务",
              importance: "A",
            },
          ],
        }),
      ).toThrow("需要玩家确认（confirm）");

      // 权威状态完整未变
      expect(runtime.getState().lastEventSeq).toBe(seqBefore);
    });

    it("expectedSeq 竞态校验：快照过期时拒绝预演", () => {
      const seq = runtime.getState().lastEventSeq;

      expect(() =>
        runtime.prepareProposals({
          actionId: "ai-prop-stale",
          turnId: "turn-1",
          events: [
            {
              type: "CHARACTER_TALKED",
              actorId: playerId,
              payload: { characterId: playerId, topic: "你好" },
              reason: "测试",
              importance: "C",
            },
          ],
          expectedSeq: seq - 1, // 传入过期序号
        }),
      ).toThrow("世界状态已变化，草稿已过期");
    });

    it("预演后若权威状态推进，提交时严格拦截过期草稿", async () => {
      const seq = runtime.getState().lastEventSeq;
      const events: ProposedEvent[] = [
        {
          type: "GOLD_CHANGED",
          actorId: playerId,
          payload: { currencyId: goldId, delta: 10 },
          reason: "收益",
          importance: "B",
        },
      ];

      const prepared = runtime.prepareProposals({
        actionId: "ai-prop-race",
        turnId: "turn-1",
        events,
        expectedSeq: seq,
      });

      // 此时玩家执行了一次休息行动，推进了权威状态的 lastEventSeq
      await runtime.submit({
        type: "rest",
        actorId: playerId,
        parameters: { hours: 1 },
      });

      // 尝试用此前预演的草稿落地，应被原子事务校验拦截
      await expect(
        runtime.submitProposals({
          actionId: "ai-prop-race",
          turnId: "turn-1",
          events,
          preparedId: prepared.id,
        }),
      ).rejects.toThrow("预演草稿不存在、已过期或与提交内容不一致");
    });
  });

  describe("submitProposals 对 confirm 与 restricted 级别的硬核门禁", () => {
    it("AI 普通批次 (ai-prop-*) 试图直接落地 confirm 级事件时予以拦截", async () => {
      await expect(
        runtime.submitProposals({
          actionId: "ai-prop-cheat-confirm",
          turnId: "turn-1",
          events: [
            {
              type: "QUEST_ADDED",
              actorId: playerId,
              payload: { questId: "quest-sneak", title: "偷跑任务" },
              reason: "企图绕过玩家确认",
              importance: "A",
            },
          ],
        }),
      ).rejects.toThrow("需要玩家确认（confirm），不能直接由 AI 批次自动落地");
    });

    it("玩家确认批次 (ai-confirm-*) 允许 confirm 级事件落地，但绝不允许 restricted 级", async () => {
      // 玩家确认操作允许落地 confirm 级别任务
      const confirmResult = await runtime.submitProposals({
        actionId: "ai-confirm-proposal-123",
        turnId: "turn-1",
        events: [
          {
            type: "QUEST_ADDED",
            actorId: playerId,
            payload: { questId: "quest-approved", title: "被批准的任务", description: "前往森林寻找失踪学者" },
            reason: "玩家确认落地",
            importance: "A",
          },
        ],
      });
      expect(confirmResult.committed).toBe(true);
      expect(runtime.getState().quests.has("quest-approved")).toBe(true);

      // 但哪怕伪造 ai-confirm-*，也绝对不准落地 restricted 级别事件
      await expect(
        runtime.submitProposals({
          actionId: "ai-confirm-cheat-restricted",
          turnId: "turn-1",
          events: [
            {
              type: "CHARACTER_DIED",
              actorId: playerId,
              payload: { characterId: playerId, cause: "猝死" },
              reason: "企图落地受限事件",
              importance: "S",
            },
          ],
        }),
      ).rejects.toThrow("属于受限级别（restricted），禁止 AI 提议落地");
    });
  });
});
