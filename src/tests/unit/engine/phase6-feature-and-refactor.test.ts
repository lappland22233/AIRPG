import { describe, expect, it } from "vitest";
import { testWorld, resetDatabase } from "@/tests/helpers/engine-test-utils";
import { createEmptyState } from "@/modules/engine/game-state";
import { createPlayerCharacter, createNpcCharacter } from "@/modules/engine/character-factory";
import { deriveTimeEvents } from "@/modules/engine/time-engine";
import { buildVoiceCards } from "@/modules/ai/prompts/dialogue-prompt";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { purgeWorldCascade } from "@/modules/save/cascade-delete-service";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { gameStatesRepository, GameStatesRepository } from "@/db/repositories/game-states-repository";
import { saveSlotsRepository } from "@/db/repositories/save-slots-repository";
import { charactersRepository } from "@/db/repositories/characters-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { itemsRepository } from "@/db/repositories/items-repository";
import { questsRepository } from "@/db/repositories/quests-repository";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { pluginDataRepository } from "@/db/repositories/plugin-data-repository";
import { parseWorldJson } from "@/modules/world/world-serializer";
import type { ProposedEvent } from "@/types";

describe("阶段六：功能补齐与结构重构（Phase 6）", () => {
  describe("1. NPC 确定性日程流转与 DialogueHints 贯通", () => {
    it("NPC 依据 worldTime 自动派生日程转移事件，且队伍成员不脱离队伍", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");
      const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: world.locations[0].id });
      state.characters.set(player.id, player);

      const loc1 = world.locations[0].id;
      const loc2 = world.locations[1].id;

      // 日程 NPC
      const scheduledNpc = createNpcCharacter(world, "t-main", {
        name: "铁匠",
        locationId: loc1,
      });
      scheduledNpc.schedule = [
        { worldTimeStart: 60, locationId: loc2, activity: "去集市进货" },
        { worldTimeStart: 240, locationId: loc1, activity: "回铁匠铺打铁" },
      ];
      state.characters.set(scheduledNpc.id, scheduledNpc);

      // 队友 NPC（即使有日程也必须跟随玩家，不得脱队自行乱跑）
      const companionNpc = createNpcCharacter(world, "t-main", {
        name: "随从",
        locationId: loc1,
      });
      companionNpc.schedule = [
        { worldTimeStart: 60, locationId: loc2, activity: "单独外出" },
      ];
      state.characters.set(companionNpc.id, companionNpc);
      state.party.push(companionNpc.id);

      // 时间从 0 推进到 100（跨过 60 分钟日程点）
      state.worldTime = 100;
      const derived = deriveTimeEvents(state, 0);

      const npcMove = derived.find((e) => e.type === "NPC_MOVED" && e.actorId === scheduledNpc.id);
      expect(npcMove).toBeDefined();
      expect(npcMove?.payload.toLocationId).toBe(loc2);
      expect(npcMove?.payload.activity).toBe("去集市进货");

      // 队友不得产生日程移动事件
      const companionMove = derived.find((e) => e.type === "NPC_MOVED" && e.actorId === companionNpc.id);
      expect(companionMove).toBeUndefined();
    });

    it("NPC dialogueHints 正确接入声音卡提示词", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");
      const locId = world.locations[0].id;

      const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: locId });
      state.characters.set(player.id, player);

      const npc = createNpcCharacter(world, "t-main", {
        name: "老船长",
        locationId: locId,
        dialogueHints: ["粗声粗气", "经常说'见鬼的风暴'"],
      });
      state.characters.set(npc.id, npc);

      const voiceCards = buildVoiceCards(state);
      expect(voiceCards).toContain("老船长");
      expect(voiceCards).toContain("说话风格与提示：粗声粗气、经常说'见鬼的风暴'");
    });
  });

  describe("2. 事件目录单一元数据来源与系统内部事件拦截", () => {
    it("AI 提议 RULESET_CHANGED / PROMISE_FULFILLED 等系统专属事件一律被拒", () => {
      const world = testWorld();
      const state = createEmptyState(world, "t-main");

      const fakeRulesetProposal: ProposedEvent = {
        type: "RULESET_CHANGED",
        payload: { fromVersion: 1, toVersion: 2 },
        reason: "AI 尝试篡改规则集",
        importance: "S",
      };
      const r1 = verifyProposalEvent(fakeRulesetProposal, state);
      expect(r1.ok).toBe(false);
      if (!r1.ok) {
        expect(r1.reason).toMatch(/系统专属内部事件/);
        expect(r1.reason).toMatch(/系统事件不可由 AI 提议/);
      }

      const fakePromiseFulfill: ProposedEvent = {
        type: "PROMISE_FULFILLED",
        payload: { promiseId: "p-1" },
        reason: "AI 尝试冒领承诺完成",
        importance: "S",
      };
      const r2 = verifyProposalEvent(fakePromiseFulfill, state);
      expect(r2.ok).toBe(false);
      if (!r2.ok) {
        expect(r2.reason).toMatch(/系统事件不可由 AI 提议/);
      }
    });
  });

  describe("3. 级联删除完整性闭环与 0 孤儿数据验证", () => {
    it("完整删除世界及其所有实体、时间线、配置、槽位与插件数据", async () => {
      await resetDatabase();
      const wId = "world-cascade-integration";
      const tId = `${wId}:main`;

      // 写入世界
      const world = { ...testWorld(), id: wId };
      await worldsRepository.put(world);

      // 写入时间线
      await timelinesRepository.put({ id: tId, worldId: wId, label: "主线", createdAt: 100 });

      // 写入状态头
      await gameStatesRepository.putHead({
        id: GameStatesRepository.headId(wId, tId),
        worldId: wId,
        timelineId: tId,
        worldTime: 100,
        rulesetVersion: 1,
        memoryIndexVersion: 1,
        lastEventSeq: 1,
        turnCount: 1,
        updatedAt: 100,
      });

      // 写入实体
      await charactersRepository.put({
        id: `c-casc-${wId}`,
        worldId: wId,
        timelineId: tId,
        name: "角色",
      } as any);

      await locationsRepository.put({
        id: `l-casc-${wId}`,
        worldId: wId,
        timelineId: tId,
        locationId: "loc-1",
      } as any);

      await itemsRepository.put({
        id: `i-casc-${wId}`,
        worldId: wId,
        timelineId: tId,
        itemId: "item-1",
      } as any);

      await questsRepository.put({
        id: `q-casc-${wId}`,
        worldId: wId,
        timelineId: tId,
        status: "active",
      } as any);

      // 写入存档槽
      await saveSlotsRepository.put({
        id: `slot-casc-${wId}`,
        worldId: wId,
        timelineId: tId,
        name: "存档槽",
        slotType: "manual",
        lastPlayedAt: 100,
        createdAt: 100,
        eventCount: 1,
        turnCount: 1,
      } as any);

      // 写入 AI 配置
      await aiConfigsRepository.put({
        id: `cfg-casc-${wId}`,
        worldId: wId,
        apiBaseUrl: "http://localhost",
        provider: "openai-compatible",
      } as any);

      // 写入插件数据
      await pluginDataRepository.put({
        id: `pdata-casc-${wId}`,
        pluginId: "test-plugin",
        worldId: wId,
        key: "test-key",
        data: {},
      } as any);

      // 执行级联删除
      const report = await purgeWorldCascade(wId);

      expect(report.timelinesDeleted).toBe(1);
      expect(report.gameStatesDeleted).toBe(1);
      expect(report.charactersDeleted).toBe(1);
      expect(report.locationsDeleted).toBe(1);
      expect(report.itemsDeleted).toBe(1);
      expect(report.questsDeleted).toBe(1);
      expect(report.saveSlotsDeleted).toBe(1);
      expect(report.aiConfigsDeleted).toBe(1);
      expect(report.pluginDataDeleted).toBe(1);

      // 验证世界及其从属实体已被完全清除（0 孤儿数据）
      expect(await worldsRepository.get(wId)).toBeUndefined();
      expect(await timelinesRepository.byWorld(wId)).toHaveLength(0);
      expect(await charactersRepository.byIndex("worldId", wId)).toHaveLength(0);
      expect(await locationsRepository.byIndex("worldId", wId)).toHaveLength(0);
      expect(await itemsRepository.byIndex("worldId", wId)).toHaveLength(0);
      expect(await questsRepository.byIndex("worldId", wId)).toHaveLength(0);
      expect(await saveSlotsRepository.listForWorld(wId)).toHaveLength(0);
      expect(await aiConfigsRepository.listForWorld(wId)).toHaveLength(0);
      expect(await pluginDataRepository.byWorld(wId)).toHaveLength(0);
    });
  });

  describe("4. 世界定义逐级版本迁移链", () => {
    it("旧版本世界 JSON 经过 WORLD_MIGRATIONS 迁移链升级至当前版本", () => {
      const oldWorldJson = JSON.stringify({
        id: "w-old",
        name: "古老世界",
        schemaVersion: 0,
        ruleset: testWorld().ruleset,
        attributeDefinitions: testWorld().attributeDefinitions,
      });

      const res = parseWorldJson(oldWorldJson);
      expect(res.ok).toBe(true);
      expect(res.world?.schemaVersion).toBe(1);
      expect(res.warnings.some((w) => w.includes("升级"))).toBe(true);
      expect(res.world?.memoryConfig).toBeDefined();
    });
  });
});
