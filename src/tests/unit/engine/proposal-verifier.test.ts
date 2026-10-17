/**
 * AI 提议事件复核器（proposal-verifier）单元测试。
 *
 * 覆盖：引用失效剔除（角色已亡 / 地点不存在）、GOLD_CHANGED 超限与余额不符剔除、
 * QUEST_* 状态机非法迁移剔除、maxAiProposedEventsPerTurn 批量截断、
 * auto（light 仅引用）/ conditional（full 全量）分级分流、隐藏类提议禁令。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { verifyProposalEvent, verifyProposalEvents } from "@/modules/engine/proposal-verifier";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import type { GameState } from "@/modules/engine/game-state";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { ProposedEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let npcId: string;
let goldId: string;
let potionId: string;

/** 当前权威状态（spawnCharacter 会替换运行时状态引用，需要时重新取） */
function state(): GameState {
  return runtime.getState();
}

/** 生成一个已死亡的 NPC（引用存在但不可行动） */
async function spawnDeadNpc(): Promise<string> {
  const npc = createNpcCharacter(world, runtime.timelineId, {
    name: "溺亡者",
    locationId: world.locations[0].id,
  });
  npc.alive = false;
  npc.actionState = "dead";
  await runtime.spawnCharacter(npc);
  return npc.id;
}

function talkEvent(actorId: string, topic = "提议"): ProposedEvent {
  return {
    type: "CHARACTER_TALKED",
    actorId,
    payload: { characterId: actorId, topic },
    reason: "AI 提议",
    importance: "C",
  };
}

describe("proposal-verifier 引用与前置复核", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    goldId = world.currencies[0].id;
    potionId = world.items.find((i) => i.name === "治疗药水")!.id;
  });

  it("引用失效剔除：角色已亡（full 剔除、light 仅引用仍通过）", async () => {
    const deadNpcId = await spawnDeadNpc();
    const event = talkEvent(deadNpcId);

    // light 只做引用存在性：角色仍在状态中 → 通过
    expect(verifyProposalEvent(event, state(), "light").ok).toBe(true);
    // full 追加角色可行动校验：已亡 → 剔除
    const full = verifyProposalEvent(event, state(), "full");
    expect(full.ok).toBe(false);
    expect(!full.ok && full.reason).toMatch(/已死亡|无法行动/);
  });

  it("引用失效剔除：地点不存在（light / full 均剔除）", () => {
    const event: ProposedEvent = {
      type: "PLAYER_MOVED",
      actorId: playerId,
      payload: { fromLocationId: world.locations[0].id, toLocationId: "ghost-location" },
      reason: "AI 提议移动",
      importance: "B",
    };
    const light = verifyProposalEvent(event, state(), "light");
    expect(light.ok).toBe(false);
    expect(!light.ok && light.reason).toMatch(/地点/);
    expect(verifyProposalEvent(event, state(), "full").ok).toBe(false);

    // 引用已不存在的角色同理
    const ghostTalk = talkEvent("ghost-character");
    expect(verifyProposalEvent(ghostTalk, state(), "light").ok).toBe(false);
  });

  it("GOLD_CHANGED：|delta| 超限与 balanceAfter 不符剔除，正常小额通过", () => {
    const over: ProposedEvent = {
      type: "GOLD_CHANGED",
      actorId: playerId,
      payload: { currencyId: goldId, delta: 100000, reason: "AI 慷慨馈赠" },
      reason: "AI 提议",
      importance: "B",
    };
    const r1 = verifyProposalEvent(over, state(), "full");
    expect(r1.ok).toBe(false);
    expect(!r1.ok && r1.reason).toMatch(/金币变动超出/);

    // balanceAfter 与「当前余额 + delta」不符 → 剔除
    const badBalance: ProposedEvent = {
      type: "GOLD_CHANGED",
      actorId: playerId,
      payload: { currencyId: goldId, delta: 10, balanceAfter: 9999, reason: "AI 幻觉余额" },
      reason: "AI 提议",
      importance: "B",
    };
    const r2 = verifyProposalEvent(badBalance, state(), "full");
    expect(r2.ok).toBe(false);
    expect(!r2.ok && r2.reason).toMatch(/余额/);

    // 合法小额变动（玩家当前余额 0，balanceAfter = 0 + 10）
    const ok: ProposedEvent = {
      type: "GOLD_CHANGED",
      actorId: playerId,
      payload: { currencyId: goldId, delta: 10, balanceAfter: 10, reason: "AI 提议奖励" },
      reason: "AI 提议",
      importance: "B",
    };
    expect(verifyProposalEvent(ok, state(), "full").ok).toBe(true);
  });

  it("QUEST_*：状态机非法迁移剔除，合法迁移通过", () => {
    const questId = world.quests[0].id; // 初始 available
    // available → completed 不在迁移表中
    const complete: ProposedEvent = {
      type: "QUEST_COMPLETED",
      payload: { questId },
      reason: "AI 提议完成任务",
      importance: "S",
    };
    const bad = verifyProposalEvent(complete, state(), "full");
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.reason).toMatch(/任务状态不允许完成/);

    // 阶段只能逐格推进：任务尚未 active
    const stage: ProposedEvent = {
      type: "QUEST_STAGE_CHANGED",
      payload: { questId, fromStage: 0, toStage: 3 },
      reason: "AI 提议跳阶段",
      importance: "A",
    };
    expect(verifyProposalEvent(stage, state(), "full").ok).toBe(false);

    // 合法迁移：available → active
    const accept: ProposedEvent = {
      type: "QUEST_ACCEPTED",
      payload: { questId },
      reason: "AI 提议接任务",
      importance: "A",
    };
    expect(verifyProposalEvent(accept, state(), "full").ok).toBe(true);
  });

  it("maxAiProposedEventsPerTurn：超出批量上限的尾部进 rejected", () => {
    const max = state().world.ruleset.eventLegality.maxAiProposedEventsPerTurn;
    const events = Array.from({ length: max + 2 }, (_, i) => talkEvent(playerId, `话题 ${i}`));
    const { accepted, rejected } = verifyProposalEvents(events, state());
    expect(accepted.length).toBe(max);
    expect(rejected.length).toBe(2);
    expect(rejected[0].reason).toMatch(/上限/);
  });

  it("分级分流：auto 跑 light（已亡角色仍通过）/ conditional 跑 full（已亡角色剔除）", async () => {
    const deadNpcId = await spawnDeadNpc();
    const stateNow = state();
    // CHARACTER_TALKED = auto → light：仅引用，通过
    const autoEvent = talkEvent(deadNpcId);
    // ITEM_ACQUIRED = conditional → full：行动角色已亡，剔除
    const conditionalEvent: ProposedEvent = {
      type: "ITEM_ACQUIRED",
      actorId: deadNpcId,
      payload: { itemId: potionId, quantity: 1 },
      reason: "AI 提议给药水",
      importance: "A",
    };

    const { accepted, rejected } = verifyProposalEvents([autoEvent, conditionalEvent], stateNow);
    expect(accepted.map((e) => e.type)).toEqual(["CHARACTER_TALKED"]);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].event.type).toBe("ITEM_ACQUIRED");
    expect(rejected[0].reason).toMatch(/已死亡|无法行动/);
  });

  it("隐藏类提议：aiMayProposeHiddenEvents === false 时拒绝 NPC_LEARNED_FACT", () => {
    const hidden: ProposedEvent = {
      type: "NPC_LEARNED_FACT",
      payload: { npcId: playerId, factId: "secret-lighthouse", sourceEventId: "evt-1" },
      reason: "AI 幕后获知",
      importance: "A",
    };
    // 默认允许 → 通过
    expect(verifyProposalEvent(hidden, state(), "full").ok).toBe(true);
    // 世界规则关闭后 → 剔除
    state().world.ruleset.eventLegality.aiMayProposeHiddenEvents = false;
    const result = verifyProposalEvent(hidden, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/隐藏/);
  });

  it("DAMAGE_APPLIED：目标已亡与超上限剔除", async () => {
    const deadNpcId = await spawnDeadNpc();
    const stateNow = state();
    // 目标已亡 → 剔除
    const hitDead: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: playerId,
      targetIds: [deadNpcId],
      payload: { targetId: deadNpcId, amount: 5, damageType: "砍击", crit: false, hpAfter: 0 },
      reason: "AI 提议",
      importance: "B",
    };
    expect(verifyProposalEvent(hitDead, stateNow, "full").ok).toBe(false);

    // 伤害超过上限（maxHp 比例上限与攻击公式上界取大）→ 剔除
    const target = stateNow.characters.get(playerId)!;
    const nuke: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: playerId,
      targetIds: [playerId],
      payload: { targetId: playerId, amount: target.maxHp * 50, damageType: "天罚", crit: true, hpAfter: 0 },
      reason: "AI 提议",
      importance: "B",
    };
    const over = verifyProposalEvent(nuke, stateNow, "full");
    expect(over.ok).toBe(false);
    expect(!over.ok && over.reason).toMatch(/伤害超过上限/);
  });
});

describe("proposal-verifier 关系/好感度类型级守卫", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
  });

  it("RELATION_CHANGED：delta 超出单条上限（MAX_RELATION_DELTA）被拒", () => {
    const over: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, dimension: "trust", delta: 11 },
      reason: "AI 一步刷满信任",
      importance: "A",
    };
    const result = verifyProposalEvent(over, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/上限/);
  });

  it("RELATION_CHANGED：dimension 非法被拒", () => {
    const bad: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, dimension: "patience", delta: 5 },
      reason: "AI 编造维度",
      importance: "A",
    };
    const result = verifyProposalEvent(bad, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/维度非法/);
  });

  it("RELATION_CHANGED：自关系被拒（subjectId 与 targetId 相同）", () => {
    const self: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: playerId, targetId: playerId, dimension: "trust", delta: 5 },
      reason: "AI 自我信任",
      importance: "A",
    };
    const result = verifyProposalEvent(self, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/指向自己/);
  });

  it("RELATION_CHANGED：合法小额变动通过", () => {
    const ok: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, dimension: "hostility", delta: -5 },
      reason: "AI 判定敌意下降",
      importance: "A",
    };
    expect(verifyProposalEvent(ok, state(), "full").ok).toBe(true);
  });

  it("FAVORABILITY_CHANGED：delta 超出单条上限被拒", () => {
    const over: ProposedEvent = {
      type: "FAVORABILITY_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, delta: -11 },
      reason: "AI 一步打崩好感",
      importance: "A",
    };
    const result = verifyProposalEvent(over, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/上限/);
  });

  it("FAVORABILITY_CHANGED：delta 非有限数被拒", () => {
    const bad: ProposedEvent = {
      type: "FAVORABILITY_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, delta: Number.NaN },
      reason: "AI 幻觉数值",
      importance: "A",
    };
    const result = verifyProposalEvent(bad, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/好感度变动/);
  });

  it("FAVORABILITY_CHANGED：自关系被拒（subjectId 与 targetId 相同）", () => {
    const self: ProposedEvent = {
      type: "FAVORABILITY_CHANGED",
      payload: { subjectId: npcId, targetId: npcId, delta: 5 },
      reason: "AI 自恋",
      importance: "A",
    };
    const result = verifyProposalEvent(self, state(), "full");
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/指向自己/);
  });

  it("FAVORABILITY_CHANGED：合法小额变动通过", () => {
    const ok: ProposedEvent = {
      type: "FAVORABILITY_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, delta: 3, valueAfter: 3, reason: "相谈甚欢" },
      reason: "AI 判定好感上升",
      importance: "A",
    };
    expect(verifyProposalEvent(ok, state(), "full").ok).toBe(true);
  });
});
