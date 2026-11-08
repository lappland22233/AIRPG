import { beforeEach, describe, expect, it } from "vitest";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import { buildTradeEvents } from "@/modules/engine/inventory-engine";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { detectAgencyViolation, verifyNarration } from "@/modules/narrative/narration-guard";
import { MemoryService } from "@/modules/memory/memory-service";
import { extractMemoriesFromEvents } from "@/modules/memory/memory-extractors";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { createBranch } from "@/modules/save/timeline-manager";
import { purgeTimelineCascade } from "@/modules/save/cascade-delete-service";
import { tokenBudgetConflicts } from "@/modules/ai/ai-config-resolver";
import type { GameEvent, GameState, NarrativeEntry, AiConfig } from "@/types";

describe("全面整改与重构验证（Remediation Integration Tests）", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  describe("1. 交易强约束与双向闭环", () => {
    it("交易缺少对方、对方不在此地或对方已死亡时强制拒绝", async () => {
      const world = testWorld();
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;
      const potion = world.items[0];

      // 1. 无交易对象
      expect(() =>
        buildTradeEvents(state, player.id, { giveGold: 10, receiveItems: [{ itemId: potion.id, quantity: 1 }] }),
      ).toThrow(/交易缺少目标对象/);

      // 2. 交易对象不在当前地点
      const distantMerchant = createNpcCharacter(world, runtime.timelineId, {
        id: "npc-far",
        name: "远方商人",
        locationId: world.locations[1].id,
      });
      state.characters.set(distantMerchant.id, distantMerchant);
      expect(() =>
        buildTradeEvents(
          state,
          player.id,
          { giveGold: 10, receiveItems: [{ itemId: potion.id, quantity: 1 }] },
          distantMerchant.id,
        ),
      ).toThrow(/交易对象不在当前地点/);

      // 3. 交易对象已死亡
      const deadMerchant = createNpcCharacter(world, runtime.timelineId, {
        id: "npc-dead",
        name: "亡者",
        locationId: player.locationId,
      });
      deadMerchant.alive = false;
      state.characters.set(deadMerchant.id, deadMerchant);
      expect(() =>
        buildTradeEvents(
          state,
          player.id,
          { giveGold: 10, receiveItems: [{ itemId: potion.id, quantity: 1 }] },
          deadMerchant.id,
        ),
      ).toThrow(/不能与已死亡的角色交易/);
    });
  });

  describe("2. 属性字典与提议校验断言", () => {
    it("verifyProposalEvent 校验 CHARACTER_SPAWNED 拒绝越界或负数属性", async () => {
      const world = testWorld();
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;

      const valid = verifyProposalEvent(
        {
          type: "CHARACTER_SPAWNED",
          actorId: player.id,
          targetIds: [],
          payload: {
            character: {
              id: "npc-test",
              name: "测试NPC",
              kind: "npc",
              locationId: world.locations[0].id,
              level: 1,
              hp: 50,
              baseAttributes: { strength: 10, agility: 10 },
            },
          },
          reason: "测试生成",
          importance: "B",
        },
        state,
      );
      expect(valid.ok).toBe(true);

      const invalidNegative = verifyProposalEvent(
        {
          type: "CHARACTER_SPAWNED",
          actorId: player.id,
          targetIds: [],
          payload: {
            character: {
              id: "npc-test-2",
              name: "异常NPC",
              kind: "npc",
              locationId: world.locations[0].id,
              level: 1,
              hp: 50,
              baseAttributes: { strength: -5 },
            },
          },
          reason: "测试生成",
          importance: "B",
        },
        state,
      );
      expect(invalidNegative.ok).toBe(false);

      const invalidExcessive = verifyProposalEvent(
        {
          type: "CHARACTER_SPAWNED",
          actorId: player.id,
          targetIds: [],
          payload: {
            character: {
              id: "npc-test-3",
              name: "超模NPC",
              kind: "npc",
              locationId: world.locations[0].id,
              level: 1,
              hp: 50,
              baseAttributes: { strength: 9999 },
            },
          },
          reason: "测试生成",
          importance: "B",
        },
        state,
      );
      expect(invalidExcessive.ok).toBe(false);
    });

    it("对已死亡角色变更关系或好感度时提议被拒", async () => {
      const world = testWorld();
      const runtime = await startTemplateWorld(world);
      const state = runtime.getState();
      const player = runtime.getPlayer()!;
      const deadNpc = createNpcCharacter(world, runtime.timelineId, {
        id: "npc-ghost",
        name: "逝者",
        locationId: player.locationId,
      });
      deadNpc.alive = false;
      state.characters.set(deadNpc.id, deadNpc);

      const relationProposal = {
        type: "RELATION_CHANGED" as const,
        actorId: player.id,
        targetIds: [deadNpc.id],
        payload: { subjectId: player.id, targetId: deadNpc.id, dimension: "trust", delta: 1 },
        reason: "加深信任",
        importance: "B" as const,
      };
      const check = verifyProposalEvent(relationProposal, state);
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain("不能对已死亡角色调整关系");
      }
    });
  });

  describe("3. 旁白自主权守卫（Agency Guard）", () => {
    it("拦截代管玩家心理、感受与决定的违规旁白", () => {
      const texts = [
        "你决定拔出宝剑冲向阴影中的怪物。",
        "你心里暗想这绝不可能发生。",
        "你感到一阵绝望涌上心头。",
        "你的脑海中闪过无数悔恨。",
        "你心中涌起强烈的愤怒。",
      ];
      for (const text of texts) {
        const result = detectAgencyViolation(text);
        expect(result.violated).toBe(true);
        const verification = verifyNarration({
          narration: text,
          proposedEventCount: 1,
          targetLength: 200,
        });
        expect(verification.ok).toBe(false);
        expect(verification.issues.some((i) => i.code === "agency_violation")).toBe(true);
      }
    });

    it("客观环境与NPC动作描写正常通过", () => {
      const text = "窗外的雨越下越大，老盐把木盒放在桌上，抬头看着门外。";
      const result = detectAgencyViolation(text);
      expect(result.violated).toBe(false);
      const verification = verifyNarration({
        narration: text,
        proposedEventCount: 1,
        targetLength: 200,
      });
      expect(verification.ok).toBe(true);
    });
  });

  describe("4. 记忆事实版本化与目标指纹隔离", () => {
    it("兑现承诺正确取代对应承诺，不因 npcId 缺省或匹配差异失效", async () => {
      const service = new MemoryService();
      await service.load("w1", "w1:main");

      const promiseMade: GameEvent = {
        id: "e1",
        timelineId: "w1:main",
        turnId: "t1",
        seq: 1,
        type: "PROMISE_MADE",
        actorId: "player",
        targetIds: ["npc-1"],
        payload: { promiseId: "prom-1", npcId: "npc-1", description: "搜寻失落的护符" },
        occurredAt: 10,
        sourceActionId: "a1",
        rulesetVersion: 1,
        importance: "S",
      };
      await service.onEventsCommitted("w1", "w1:main", [promiseMade]);

      const promiseFulfilled: GameEvent = {
        id: "e2",
        timelineId: "w1:main",
        turnId: "t2",
        seq: 2,
        type: "PROMISE_FULFILLED",
        actorId: "player",
        targetIds: ["npc-1"],
        payload: { promiseId: "prom-1", npcId: "npc-1", rewardGranted: true },
        occurredAt: 20,
        sourceActionId: "a2",
        rulesetVersion: 1,
        importance: "S",
      };
      await service.onEventsCommitted("w1", "w1:main", [promiseFulfilled]);

      const stored = await memoriesRepository.byTimeline("w1:main");
      const madeRecord = stored.find((m) => m.sourceEventIds.includes("e1"));
      const fulfilledRecord = stored.find((m) => m.sourceEventIds.includes("e2"));

      expect(madeRecord?.status).toBe("superseded");
      expect(madeRecord?.supersededBy).toBe(fulfilledRecord?.id);
      expect(fulfilledRecord?.status).toBe("active");
    });

    it("不同物品的 story 记忆带有 target 指纹，不会误冲刷彼此", async () => {
      const service = new MemoryService();
      await service.load("w1", "w1:main");

      const item1Event: GameEvent = {
        id: "e-item-1",
        timelineId: "w1:main",
        turnId: "t1",
        seq: 1,
        type: "ITEM_ACQUIRED",
        actorId: "player",
        targetIds: [],
        payload: { itemId: "item-sword", quantity: 1 },
        occurredAt: 10,
        sourceActionId: "a1",
        rulesetVersion: 1,
        importance: "A",
      };

      const item2Event: GameEvent = {
        id: "e-item-2",
        timelineId: "w1:main",
        turnId: "t2",
        seq: 2,
        type: "ITEM_ACQUIRED",
        actorId: "player",
        targetIds: [],
        payload: { itemId: "item-shield", quantity: 1 },
        occurredAt: 20,
        sourceActionId: "a2",
        rulesetVersion: 1,
        importance: "A",
      };

      await service.onEventsCommitted("w1", "w1:main", [item1Event]);
      await service.onEventsCommitted("w1", "w1:main", [item2Event]);

      const stored = await memoriesRepository.byTimeline("w1:main");
      const swordMemory = stored.find((m) => m.sourceEventIds.includes("e-item-1"));
      const shieldMemory = stored.find((m) => m.sourceEventIds.includes("e-item-2"));

      expect(swordMemory?.status).toBe("active");
      expect(shieldMemory?.status).toBe("active");
    });
  });

  describe("5. 时间线分支与数据持久化保护", () => {
    it("主时间线禁止被级联删除", async () => {
      await expect(purgeTimelineCascade("world-demo", "world-demo:main")).rejects.toThrow(
        /主时间线禁止级联删除/,
      );
      await expect(purgeTimelineCascade("world-demo", "main")).rejects.toThrow(
        /主时间线禁止级联删除/,
      );
    });

    it("创建分支时完整复制历史叙事记录", async () => {
      const world = testWorld();
      const runtime = await startTemplateWorld(world);
      const sourceTimelineId = runtime.timelineId;

      const entry1: NarrativeEntry = {
        id: "narr-1",
        worldId: world.id,
        timelineId: sourceTimelineId,
        turnId: "t1",
        seq: 1,
        narration: "灰鸦港的第一声晨钟敲响。",
        dialogue: [],
        eventIds: [],
        createdAt: 1000,
      };
      const entry2: NarrativeEntry = {
        id: "narr-2",
        worldId: world.id,
        timelineId: sourceTimelineId,
        turnId: "t2",
        seq: 2,
        narration: "老盐端上一盘热气腾腾的烤鱼。",
        dialogue: [],
        eventIds: [],
        createdAt: 2000,
      };
      await narrativeHistoryRepository.put(entry1);
      await narrativeHistoryRepository.put(entry2);

      const branch = await createBranch(world.id, sourceTimelineId, 2, { label: "测试分支" });
      const branchNarratives = await narrativeHistoryRepository.byTimeline(branch.id);

      expect(branchNarratives.length).toBe(2);
      expect(branchNarratives.some((n) => n.narration.includes("灰鸦港"))).toBe(true);
      expect(branchNarratives.some((n) => n.narration.includes("老盐"))).toBe(true);
      expect(branchNarratives.every((n) => n.timelineId === branch.id)).toBe(true);
    });
  });

  describe("6. AI 预算冲突计算", () => {
    it("预留输入 Token 时准确侦测预算不足配置", () => {
      const mockConfig: Partial<AiConfig> = {
        maxOutputTokens: 3000,
        agentConfig: {
          maxRequests: 5,
          maxStepsPerAgent: 3,
          maxToolCalls: 10,
          maxDurationMs: 30000,
          maxTotalTokens: 3200, // 3000 输出 + 500 最低输入估算 = 3500 > 3200
        },
      };
      const conflicts = tokenBudgetConflicts(mockConfig as AiConfig);
      expect(conflicts.length).toBeGreaterThan(0);
      expect(conflicts[0].budget).toBe(3200);
    });
  });
});
