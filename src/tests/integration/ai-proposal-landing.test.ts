/**
 * AI 提议事件落地（集成测试）。
 *
 * 1. 重建一致性（核心）：submit → submitProposals → serialize() 快照 A → GameRuntime.load() →
 *    serialize() 快照 B，断言 characters/quests/items/locations/worldTime/turnCount/lastEventSeq/
 *    currentEndingId/weeklyWeekIndex 全等（uuid 与墙上时钟先归一化，见 normalizeForCompare 注释）；
 * 2. turnCount 污染回归：submit ×N + submitProposals ×N → load 后 turnCount === N
 *    （含状态头缺失时的兜底计数路径：伪行动不得计入）；
 * 3. 失败隔离：玩家回合 + 叙事条目持久化后 submitProposals 抛错 →
 *    事件日志无新事件、entry 仍在 narrativeHistoryRepository、玩家状态不变；
 * 4. confirm 流转：确认落地 → landed、重复确认幂等；下一玩家行动后 pending 标 stale、再确认被拒；
 * 5. transaction.commit 合并写入回归：写入 lastSnapshotId 后再提交一次，lastSnapshotId 未被抹掉。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { EventStore } from "@/modules/engine/event-store";
import { GameStatesRepository, gameStatesRepository } from "@/db/repositories/game-states-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { countInInventory } from "@/modules/engine/inventory-engine";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { normalizeForCompare, resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { AiProposalRecord, SerializedGameState } from "@/types/save";
import type { ProposedEvent, WorldDefinition } from "@/types";
import { MAX_RELATION_DELTA } from "@/modules/engine/favorability";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let goldId: string;
let potionId: string;
let timelineId: string;

/** 重建一致性比对字段（任务书指定的全等字段集） */
function pickRebuildFields(s: SerializedGameState) {
  return {
    characters: s.characters,
    quests: s.quests,
    items: s.items,
    locations: s.locations,
    worldTime: s.worldTime,
    turnCount: s.turnCount,
    lastEventSeq: s.lastEventSeq,
    currentEndingId: s.currentEndingId,
    weeklyWeekIndex: s.weeklyWeekIndex,
  };
}

function talkEvent(topic = "提议"): ProposedEvent {
  return {
    type: "CHARACTER_TALKED",
    actorId: playerId,
    payload: { characterId: playerId, topic },
    reason: "AI 提议",
    importance: "C",
  };
}

function goldEvent(delta: number, balanceAfter?: number): ProposedEvent {
  return {
    type: "GOLD_CHANGED",
    actorId: playerId,
    payload: { currencyId: goldId, delta, reason: "AI 提议奖励", ...(balanceAfter === undefined ? {} : { balanceAfter }) },
    reason: "AI 提议",
    importance: "B",
  };
}

function acquirePotionEvent(): ProposedEvent {
  return {
    type: "ITEM_ACQUIRED",
    actorId: playerId,
    payload: { itemId: potionId, quantity: 1 },
    reason: "AI 提议赠予药水",
    importance: "A",
  };
}

/** 构造 confirm 级待确认记录（工作流状态，不进 GameState） */
function proposalRecord(overrides: Partial<AiProposalRecord> & Pick<AiProposalRecord, "id" | "event">): AiProposalRecord {
  return {
    worldId: world.id,
    timelineId,
    turnId: "turn-000000000000001",
    batchActionId: "ai-prop-turn-000000000000001",
    index: 0,
    tier: "confirm",
    confirmPrompt: "AI 提议了重大事件",
    status: "pending",
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("AI 提议事件落地（集成）", () => {
  beforeEach(async () => {
    await resetDatabase();
    setActivePinia(createPinia());
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    goldId = world.currencies[0].id;
    potionId = world.items.find((i) => i.name === "治疗药水")!.id;
    timelineId = runtime.timelineId;
  });

  it("重建一致性（核心）：落地后 serialize 快照经 load 重放逐字段全等", async () => {
    await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: world.locations[1].id },
      turnId: "turn-a",
    });
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 }, turnId: "turn-b" });
    await runtime.submitProposals({
      actionId: "ai-prop-turn-b",
      turnId: "turn-b",
      events: [talkEvent(), goldEvent(5), acquirePotionEvent()],
    });

    const snapshotA = pickRebuildFields(runtime.serialize());
    const reloaded = await GameRuntime.load(world.id, timelineId);
    expect(reloaded).not.toBeNull();
    const snapshotB = pickRebuildFields(reloaded!.serialize());
    // 全等比对：唯一差异是天生随机的 uuid（空状态生成的 locationRuntime.id、载荷缺省 instanceId、
    // 归约时引用的事件 id），经 normalizeForCompare 归一化后其余字段严格全等
    expect(normalizeForCompare(snapshotB)).toEqual(normalizeForCompare(snapshotA));
  });

  it("turnCount 污染回归：submit ×N + submitProposals ×N → load 后 turnCount === N", async () => {
    const N = 2;
    for (let i = 0; i < N; i++) {
      await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 }, turnId: `turn-${i}` });
      await runtime.submitProposals({
        actionId: `ai-prop-turn-${i}`,
        turnId: `turn-${i}`,
        events: [talkEvent()],
      });
    }
    expect(runtime.getState().turnCount).toBe(N);

    // 状态头存在：以状态头为准
    const withHead = await GameRuntime.load(world.id, timelineId);
    expect(withHead!.getState().turnCount).toBe(N);

    // 状态头缺失：走兜底计数——旧实现按 sourceActionId 去重会把 spawn_character / AI 提议批计入
    await gameStatesRepository.delete(GameStatesRepository.headId(world.id, timelineId));
    const withoutHead = await GameRuntime.load(world.id, timelineId);
    expect(withoutHead!.getState().turnCount).toBe(N);
  });

  it("P2-4：并发连点只结算一次（第二次被拒），回合数不翻倍", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const turnBefore = gameRuntime.getState().turnCount;

    const [first, second] = await Promise.all([game.submitAction("rest", { hours: 1 }), game.submitAction("rest", { hours: 1 })]);
    const results = [first, second];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)[0].error).toMatch(/结算中/);
    expect(gameRuntime.getState().turnCount).toBe(turnBefore + 1);
  });

  it("P2-5：重试叙事只重写文本，不重复落地（状态不变 + 明确提示）", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);

    const stateBefore = normalizeForCompare(gameRuntime.serialize());
    const entriesBefore = (await narrativeHistoryRepository.byTimeline(timelineId)).length;
    await game.retryNarration();

    expect(normalizeForCompare(gameRuntime.serialize())).toEqual(stateBefore);
    expect((await narrativeHistoryRepository.byTimeline(timelineId)).length).toBe(entriesBefore);
    expect(useToast().toast.value?.message).toMatch(/首次落地为准/);
  });

  it("失败隔离：submitProposals 抛错时事件日志无新事件、叙事条目仍在、玩家状态不变", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    // 玩家回合 + 叙事条目持久化（store 真实流程：submitAction → generateNarration 落库）
    const played = await game.submitAction("rest", { hours: 1 });
    expect(played.ok).toBe(true);
    const gameRuntime = game.getRuntime()!;
    const entriesBefore = await narrativeHistoryRepository.byTimeline(timelineId);
    expect(entriesBefore.length).toBeGreaterThan(0);

    // 造一条注定归约失败的 confirm 提议（玩家没有治疗药水 → ITEM_REMOVED 抛「物品数量不足」），
    // 但它能通过 full 复核（物品存在、数量 ≤ 堆叠上限），失败发生在落地阶段
    const broken = proposalRecord({
      id: "prop-broken-0-00000000",
      event: {
        type: "ITEM_REMOVED",
        actorId: playerId,
        payload: { itemId: potionId, quantity: 1 },
        reason: "AI 提议没收药水",
        importance: "A",
      },
    });
    await aiProposalsRepository.put(broken);

    const store = new EventStore(world.id, timelineId);
    const eventsBefore = (await store.loadAll()).length;
    const stateBefore = normalizeForCompare(gameRuntime.serialize());

    const result = await game.confirmProposal(broken.id);
    expect(result.ok).toBe(false);

    // 硬约束：玩家回合与叙事绝不回滚
    expect((await store.loadAll()).length).toBe(eventsBefore);
    expect((await narrativeHistoryRepository.byTimeline(timelineId)).map((e) => e.id)).toEqual(
      entriesBefore.map((e) => e.id),
    );
    expect(normalizeForCompare(gameRuntime.serialize())).toEqual(stateBefore);
    // store 降级为 warning toast
    expect(useToast().toast.value?.kind).toBe("warning");
    expect(useToast().toast.value?.message).toBe("AI 提议落地失败，已忽略");
  });

  it("confirm 流转：确认落地 → landed、重复确认幂等；下一玩家行动后 pending 标 stale、再确认被拒", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;

    const rec1 = proposalRecord({ id: "prop-turn-1-0-aaaaaaaa", event: acquirePotionEvent() });
    const rec2 = proposalRecord({ id: "prop-turn-1-1-bbbbbbbb", event: goldEvent(3) });
    await aiProposalsRepository.putMany([rec1, rec2]);
    await game.refreshProposals();
    expect(game.proposals.map((p) => p.id).sort()).toEqual([rec1.id, rec2.id].sort());

    const turnCountBefore = gameRuntime.getState().turnCount;
    const entriesBefore = (await narrativeHistoryRepository.byTimeline(timelineId)).length;
    const eventsBefore = (await new EventStore(world.id, timelineId).loadAll()).length;

    // 确认落地：status=landed、事件落地生效、新建一条本地叙事条目、回合数不变
    const ok1 = await game.confirmProposal(rec1.id);
    expect(ok1.ok).toBe(true);
    expect((await aiProposalsRepository.get(rec1.id))!.status).toBe("landed");
    expect(countInInventory(gameRuntime.getPlayer()!, potionId)).toBe(1);
    expect(gameRuntime.getState().turnCount).toBe(turnCountBefore);
    const eventsAfterLand = (await new EventStore(world.id, timelineId).loadAll()).length;
    expect(eventsAfterLand).toBeGreaterThan(eventsBefore);
    expect((await narrativeHistoryRepository.byTimeline(timelineId)).length).toBe(entriesBefore + 1);
    expect(game.proposals.map((p) => p.id)).toEqual([rec2.id]);

    // 重复确认 = duplicate no-op（幂等：不产生新事件、不产生新条目）
    const ok2 = await game.confirmProposal(rec1.id);
    expect(ok2.ok).toBe(true);
    expect((await new EventStore(world.id, timelineId).loadAll()).length).toBe(eventsAfterLand);
    expect((await narrativeHistoryRepository.byTimeline(timelineId)).length).toBe(entriesBefore + 1);

    // 下一玩家行动：遗留 pending 标 stale，再确认被拒
    const next = await game.submitAction("rest", { hours: 1 });
    expect(next.ok).toBe(true);
    expect((await aiProposalsRepository.get(rec2.id))!.status).toBe("stale");
    const ok3 = await game.confirmProposal(rec2.id);
    expect(ok3.ok).toBe(false);
    expect(game.proposals.map((p) => p.id)).toEqual([]);
  });

  it("transaction.commit 合并写入回归：lastSnapshotId 不被状态头覆盖抹掉", async () => {
    const head = (await gameStatesRepository.getHead(world.id, timelineId))!;
    await gameStatesRepository.putHead({ ...head, lastSnapshotId: "snap-regression" });

    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 }, turnId: "turn-1" });
    await runtime.submitProposals({ actionId: "ai-prop-turn-1", turnId: "turn-1", events: [talkEvent()] });

    const after = (await gameStatesRepository.getHead(world.id, timelineId))!;
    // 其它写入者维护的字段保留
    expect(after.lastSnapshotId).toBe("snap-regression");
    // 本次提交推进的字段照常写入
    expect(after.turnCount).toBe(1);
    expect(after.lastEventSeq).toBe(runtime.getState().lastEventSeq);
  });

  it("confirm 路径钳制回归：超限 RELATION_CHANGED delta 经 confirmProposal 落地后被钳制", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const npcId = world.npcs![0].id;

    // 获取 NPC 当前对玩家的信任值
    const npcBefore = gameRuntime.getState().characters.get(npcId)!;
    const trustBefore = npcBefore.relationships[playerId]?.dimensions.trust ?? 0;

    // 构造超限 RELATION_CHANGED confirm 提议（delta=999 > MAX_RELATION_DELTA=20）
    const overLimitRecord = proposalRecord({
      id: "prop-clamp-relation-0000",
      event: {
        type: "RELATION_CHANGED",
        payload: { subjectId: npcId, targetId: playerId, dimension: "trust", delta: 999 },
        reason: "AI 一步刷满信任",
        importance: "A",
      },
    });
    await aiProposalsRepository.put(overLimitRecord);

    const result = await game.confirmProposal(overLimitRecord.id);
    expect(result.ok).toBe(true);
    expect((await aiProposalsRepository.get(overLimitRecord.id))!.status).toBe("landed");

    // 验证：关系维度只增加了 MAX_RELATION_DELTA（20），而非原始的 999
    const npcAfter = gameRuntime.getState().characters.get(npcId)!;
    const trustAfter = npcAfter.relationships[playerId]?.dimensions.trust ?? 0;
    expect(trustAfter - trustBefore).toBe(MAX_RELATION_DELTA);
  });

  it("confirm 路径钳制回归：超限 DAMAGE_APPLIED amount 经 confirmProposal 落地后被钳制", async () => {
    const game = useGameStore();
    await game.ensureGame(world.id);
    const gameRuntime = game.getRuntime()!;
    const npcId = world.npcs![0].id;
    const npc = gameRuntime.getState().characters.get(npcId)!;
    const hpBefore = npc.hp;

    // 构造超限 DAMAGE_APPLIED confirm 提议（amount=999999 远超上限）
    const overLimitRecord = proposalRecord({
      id: "prop-clamp-damage-00000",
      event: {
        type: "DAMAGE_APPLIED",
        actorId: playerId,
        targetIds: [npcId],
        payload: { targetId: npcId, amount: 999999, damageType: "天罚", crit: true },
        reason: "AI 提议秒杀",
        importance: "B",
      },
    });
    await aiProposalsRepository.put(overLimitRecord);

    const result = await game.confirmProposal(overLimitRecord.id);
    expect(result.ok).toBe(true);
    expect((await aiProposalsRepository.get(overLimitRecord.id))!.status).toBe("landed");

    // 验证：落地事件日志里的 amount 已被钳制到上界，而非原始的 999999。
    // （只看 hp 不够：归约器自身也会把 hp 钳到 0，无法区分绕过与未绕过验证器钳制）
    const landed = (await new EventStore(world.id, timelineId).loadAll())
      .filter((e) => e.sourceActionId === `ai-confirm-${overLimitRecord.id}` && e.type === "DAMAGE_APPLIED");
    expect(landed).toHaveLength(1);
    const landedAmount = Number(landed[0].payload.amount);
    expect(landedAmount).toBeLessThan(999999);
    expect(landedAmount).toBeGreaterThan(0);
    const npcAfter = gameRuntime.getState().characters.get(npcId)!;
    expect(hpBefore - npcAfter.hp).toBe(Math.min(hpBefore, Math.floor(landedAmount)));
  });
});
