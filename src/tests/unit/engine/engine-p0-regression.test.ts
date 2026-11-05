/**
 * P0 引擎缺陷回归测试：NaN 防御、校验器副作用、一击必杀、提交串行化、队列隔离。
 *
 * 每项测试在修复前应**失败**（红），修复后通过（绿）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { applyEvent, cloneGameState, type GameState } from "@/modules/engine/game-state";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { createEmptyState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { verifyProposalEvent, verifyProposalEvents } from "@/modules/engine/proposal-verifier";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, ProposedEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let npcId: string;

/** 构造完整 GameEvent（直接调归约层 applyEvent 时使用） */
function makeEvent(state: GameState, type: string, payload: Record<string, unknown>, actorId?: string): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-test",
    seq: state.lastEventSeq + 1,
    type,
    actorId,
    targetIds: [],
    payload,
    occurredAt: state.worldTime,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: "A",
  };
}

describe("P0-1: NaN 防御——character-reducer", () => {
  let state: GameState;

  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
    state = cloneGameState(runtime.getState());
  });

  it("DAMAGE_APPLIED amount 为 NaN 时不污染 hp（跳过事件）", () => {
    const target = state.characters.get(playerId)!;
    const hpBefore = target.hp;

    const event = makeEvent(state, "DAMAGE_APPLIED", {
      targetId: playerId,
      amount: NaN,
      damageType: "test",
      crit: false,
      hpAfter: 0,
      defeatMode: "death",
    }, playerId);

    applyEvent(state, event);
    // NaN 不得写入 hp——hp 应保持原值或事件被跳过
    expect(state.characters.get(playerId)!.hp).toBe(hpBefore);
    expect(Number.isFinite(state.characters.get(playerId)!.hp)).toBe(true);
  });

  it("DAMAGE_APPLIED amount 为 Infinity 时不污染 hp", () => {
    const target = state.characters.get(playerId)!;
    const hpBefore = target.hp;

    const event = makeEvent(state, "DAMAGE_APPLIED", {
      targetId: playerId,
      amount: Infinity,
      damageType: "test",
      crit: false,
      hpAfter: 0,
      defeatMode: "death",
    }, playerId);

    applyEvent(state, event);
    expect(state.characters.get(playerId)!.hp).toBe(hpBefore);
    expect(Number.isFinite(state.characters.get(playerId)!.hp)).toBe(true);
  });

  it("RELATION_CHANGED delta 为 NaN 时不污染关系维度", () => {
    const event = makeEvent(state, "RELATION_CHANGED", {
      subjectId: npcId,
      targetId: playerId,
      dimension: "trust",
      delta: NaN,
    });

    applyEvent(state, event);
    const npc = state.characters.get(npcId)!;
    const rel = npc.relationships[playerId];
    // NaN 不得写入关系维度
    if (rel) {
      expect(Number.isFinite(rel.dimensions.trust)).toBe(true);
    }
    // 如果关系不存在（事件被跳过），也是正确行为
  });

  it("RELATION_CHANGED delta 为非数字字符串时不污染关系维度", () => {
    const event = makeEvent(state, "RELATION_CHANGED", {
      subjectId: npcId,
      targetId: playerId,
      dimension: "trust",
      delta: "abc",
    });

    applyEvent(state, event);
    const npc = state.characters.get(npcId)!;
    const rel = npc.relationships[playerId];
    if (rel) {
      expect(Number.isFinite(rel.dimensions.trust)).toBe(true);
    }
  });

  it("FAVORABILITY_CHANGED delta 为 NaN 时不污染好感度", () => {
    const event = makeEvent(state, "FAVORABILITY_CHANGED", {
      subjectId: npcId,
      targetId: playerId,
      delta: NaN,
    });

    applyEvent(state, event);
    const npc = state.characters.get(npcId)!;
    const rel = npc.relationships[playerId];
    if (rel) {
      expect(Number.isFinite(rel.favorability ?? 0)).toBe(true);
    }
  });

  it("EXPERIENCE_GAINED amount 为 NaN 时不污染经验", () => {
    const expBefore = state.characters.get(playerId)!.experience;

    const event = makeEvent(state, "EXPERIENCE_GAINED", {
      characterId: playerId,
      amount: NaN,
      totalAfter: 0,
      reason: "test",
    }, playerId);

    applyEvent(state, event);
    expect(Number.isFinite(state.characters.get(playerId)!.experience)).toBe(true);
    expect(state.characters.get(playerId)!.experience).toBe(expBefore);
  });
});

describe("P0-1: NaN 防御——combat-events buildDamageEvents", () => {
  let state: GameState;

  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
    state = cloneGameState(runtime.getState());
  });

  it("buildDamageEvents amount 为 NaN 时视为 0 伤害", async () => {
    const { buildDamageEvents } = await import("@/modules/engine/combat-events");
    const events = buildDamageEvents(state, playerId, npcId, NaN, {
      damageType: "test",
      crit: false,
    });
    // NaN 伤害应被视为 0 而非产生 NaN 事件
    expect(events.length).toBeGreaterThanOrEqual(1);
    const damageEvent = events[0];
    expect(Number.isFinite(Number(damageEvent.payload.amount))).toBe(true);
    expect(Number(damageEvent.payload.amount)).toBe(0);
  });
});

describe("P0-1: NaN 防御——turn-pipeline randomState 校验", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
  });

  it("加载时 COMBAT_SESSION_UPDATED 含非法 randomState 抛明确错误", async () => {
    // 构造一个包含非法 randomState 的事件流，验证 load 不会静默产生 NaN 种子
    // 这里测试的是：如果 randomState 非有限数或非负，应抛出可诊断的错误
    const { worldsRepository } = await import("@/db/repositories/worlds-repository");
    const { timelinesRepository } = await import("@/db/repositories/timelines-repository");
    const { eventsRepository } = await import("@/db/repositories/events-repository");
    const { gameStatesRepository } = await import("@/db/repositories/game-states-repository");

    await worldsRepository.put(world);
    const timeline = await timelinesRepository.ensureMain(world.id);

    // 写入一个包含非法 randomState 的 COMBAT_SESSION_UPDATED 事件
    const badEvent: GameEvent = {
      id: uuid(),
      timelineId: timeline.id,
      turnId: "turn-bad",
      seq: 1,
      type: "COMBAT_SESSION_UPDATED",
      actorId: "",
      targetIds: [],
      payload: {
        session: {
          id: "combat-test",
          worldId: world.id,
          timelineId: timeline.id,
          status: "active",
          mode: "lethal",
          round: 1,
          turnOrder: [],
          currentTurnIndex: 0,
          participants: [],
          commandSequence: 0,
        },
        randomState: NaN, // 非法种子
      },
      occurredAt: 0,
      sourceActionId: "action-bad",
      rulesetVersion: 1,
      importance: "C",
    };
    await eventsRepository.put(badEvent);
    // 写入 head 使 load 不会因 events.length===0 && !head 返回 null
    await gameStatesRepository.putHead({
      id: `head-${world.id}-${timeline.id}`,
      worldId: world.id,
      timelineId: timeline.id,
      turnCount: 0,
      lastEventSeq: 1,
      worldTime: 0,
      rulesetVersion: 1,
      memoryIndexVersion: 0,
      updatedAt: Date.now(),
    });

    // load 应该抛出明确错误而非静默产生 NaN 种子
    await expect(GameRuntime.load(world.id, timeline.id)).rejects.toThrow(/randomState|种子|seed/i);
  });
});

describe("P0-2: proposal-verifier 去副作用化", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
  });

  it("verifyProposalEvent 不修改入参 payload（Object.freeze 验证）", () => {
    const state = runtime.getState();
    const target = state.characters.get(playerId)!;

    const event: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: playerId,
      targetIds: [playerId],
      payload: Object.freeze({
        targetId: playerId,
        amount: target.maxHp * 50, // 超上限，应被钳制
        damageType: "天罚",
        crit: true,
        hpAfter: 0,
      }),
      reason: "AI 提议",
      importance: "B",
    };

    // 冻结 payload 后调用 verify：如果仍尝试修改 payload 会抛 TypeError
    const originalAmount = event.payload.amount;
    const result = verifyProposalEvent(event, state);
    // 入参 payload 不被修改
    expect(event.payload.amount).toBe(originalAmount);
    // 验证仍然通过（钳制后的值在返回的 patchedEvent 中）
    expect(result.ok).toBe(true);
  });

  it("verifyProposalEvent 不修改 RELATION_CHANGED 入参 payload", () => {
    const state = runtime.getState();
    const event: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: Object.freeze({
        subjectId: npcId,
        targetId: playerId,
        dimension: "trust",
        delta: 999, // 超上限
      }),
      reason: "AI 一步刷满",
      importance: "A",
    };

    const originalDelta = event.payload.delta;
    const result = verifyProposalEvent(event, state);
    expect(event.payload.delta).toBe(originalDelta);
    expect(result.ok).toBe(true);
  });

  it("verifyProposalEvents 批量超限截断不对被丢弃事件产生副作用", () => {
    const state = runtime.getState();
    const max = state.world.ruleset.eventLegality.maxAiProposedEventsPerTurn;

    // 构造 max+1 个合法事件，最后一个超限
    const events: ProposedEvent[] = Array.from({ length: max + 1 }, (_, i) => ({
      type: "CHARACTER_TALKED" as const,
      actorId: playerId,
      payload: Object.freeze({ characterId: playerId, topic: `话题 ${i}` }),
      reason: "AI 提议",
      importance: "C" as const,
    }));

    const { accepted, rejected } = verifyProposalEvents(events, state);
    expect(accepted.length).toBe(max);
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason).toMatch(/上限/);
    // 被丢弃的事件 payload 未被修改（freeze 保证：若尝试修改会 TypeError）
  });

  it("verifyProposalEvents 超限截断在类型守卫之前执行（被截断事件不经过守卫）", () => {
    const state = runtime.getState();
    const max = state.world.ruleset.eventLegality.maxAiProposedEventsPerTurn;

    // 先放 max 个合法事件占满配额
    const filler: ProposedEvent[] = Array.from({ length: max }, (_, i) => ({
      type: "CHARACTER_TALKED" as const,
      actorId: playerId,
      payload: { characterId: playerId, topic: `话题 ${i}` },
      reason: "AI 提议",
      importance: "C" as const,
    }));

    // 再放一个会触发钳制的事件（超限后应直接截断，不执行钳制）
    const clampable: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: playerId,
      targetIds: [playerId],
      payload: { targetId: playerId, amount: 999999, damageType: "天罚", crit: true, hpAfter: 0 },
      reason: "AI 提议",
      importance: "B",
    };

    const allEvents = [...filler, clampable];
    const originalAmount = clampable.payload.amount;
    const { rejected } = verifyProposalEvents(allEvents, state);

    // clampable 应因超限被拒绝
    expect(rejected.length).toBe(1);
    expect(rejected[0].reason).toMatch(/上限/);
    // 且其 payload 未被钳制修改（截断在守卫之前）
    expect(clampable.payload.amount).toBe(originalAmount);
  });
});

describe("P0-3: DAMAGE_APPLIED 无 actorId 一击必杀封堵", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
  });

  it("DAMAGE_APPLIED 缺少 actorId 时直接 reject（不给宽松上限）", () => {
    const state = runtime.getState();
    const target = state.characters.get(npcId)!;

    const event: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      // 无 actorId
      targetIds: [npcId],
      payload: { targetId: npcId, amount: target.maxHp, damageType: "秒杀", crit: true, hpAfter: 0 },
      reason: "AI 无来源伤害",
      importance: "B",
    };

    const result = verifyProposalEvent(event, state);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/actorId|行动角色|攻击者/i);
  });

  it("DAMAGE_APPLIED actorId 不是有效角色时 reject", () => {
    const state = runtime.getState();
    const target = state.characters.get(npcId)!;

    const event: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: "ghost-attacker",
      targetIds: [npcId],
      payload: { targetId: npcId, amount: target.maxHp, damageType: "幽灵攻击", crit: true, hpAfter: 0 },
      reason: "AI 虚构攻击者",
      importance: "B",
    };

    const result = verifyProposalEvent(event, state);
    expect(result.ok).toBe(false);
  });

  it("DAMAGE_APPLIED 有合法 actorId 时正常通过（钳制到上界）", () => {
    const state = runtime.getState();
    const target = state.characters.get(npcId)!;

    const event: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: playerId,
      targetIds: [npcId],
      payload: { targetId: npcId, amount: target.maxHp * 2, damageType: "重击", crit: true, hpAfter: 0 },
      reason: "AI 提议攻击",
      importance: "B",
    };

    const result = verifyProposalEvent(event, state);
    expect(result.ok).toBe(true);
  });
});

describe("P2-5: enqueue 队列隔离", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
  });

  it("前一个 enqueue 任务 rejection 不污染后续队列", async () => {
    // 提交一个必然失败的行动（战斗中提交非战斗行动）
    // 然后提交一个合法行动，验证后者不被前者的 rejection 影响
    const badPromise = runtime.submit({
      type: "nonexistent_action_type",
      actorId: playerId,
    }).catch((e) => e); // 捕获错误

    const goodPromise = runtime.submit({
      type: "rest",
      actorId: playerId,
      parameters: { hours: 1 },
    });

    const [badResult, goodResult] = await Promise.all([badPromise, goodPromise]);
    // 第一个应该失败
    expect(badResult).toBeInstanceOf(Error);
    // 第二个应该成功（不被第一个的 rejection 污染）
    expect(goodResult).toHaveProperty("committed", true);
  });
});
