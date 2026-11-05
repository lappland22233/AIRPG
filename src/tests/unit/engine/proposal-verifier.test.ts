/**
 * AI 提议事件复核器（proposal-verifier）单元测试。
 *
 * 覆盖：引用失效剔除（角色已亡 / 地点不存在）、GOLD_CHANGED 超限与余额不符剔除、
 * QUEST_* 状态机非法迁移剔除、maxAiProposedEventsPerTurn 批量截断、
 * 统一复核强度（auto 层级同样过类型守卫，见 docs/review-2026-10-18.md P0-1）、
 * 世界时间/等级/经验/目标进度守卫与归约层钳制、系统事件禁用、隐藏类提议禁令。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { verifyProposalEvent, verifyProposalEvents } from "@/modules/engine/proposal-verifier";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { applyEvent, type GameState } from "@/modules/engine/game-state";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, ProposedEvent, WorldDefinition } from "@/types";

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

/** 构造完整 GameEvent（直接调归约层 applyEvent 时使用） */
function reducerEvent(type: string, payload: Record<string, unknown>, actorId?: string): GameEvent {
  return {
    id: uuid(),
    timelineId: runtime.timelineId,
    turnId: "turn-test",
    seq: 1,
    type,
    actorId,
    targetIds: [],
    payload,
    occurredAt: state().worldTime,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: "A",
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

  it("引用失效剔除：角色已亡 → 剔除（统一强度，不存在只查引用的降级路径）", async () => {
    const deadNpcId = await spawnDeadNpc();
    const event = talkEvent(deadNpcId);

    const result = verifyProposalEvent(event, state());
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/已死亡|无法行动/);
  });

  it("引用失效剔除：地点不存在 / 角色不存在", () => {
    const event: ProposedEvent = {
      type: "PLAYER_MOVED",
      actorId: playerId,
      payload: { fromLocationId: world.locations[0].id, toLocationId: "ghost-location" },
      reason: "AI 提议移动",
      importance: "B",
    };
    const refResult = verifyProposalEvent(event, state());
    expect(refResult.ok).toBe(false);
    expect(!refResult.ok && refResult.reason).toMatch(/地点/);

    // 引用已不存在的角色同理
    const ghostTalk = talkEvent("ghost-character");
    expect(verifyProposalEvent(ghostTalk, state()).ok).toBe(false);
  });

  it("技能、行动时钟、战斗检查点和战利品内部事件不能由 AI 提议", () => {
    const payloads: Array<[string, Record<string, unknown>]> = [
      ["SKILL_LEARNED", { characterId: playerId, skillId: "any", level: 1 }],
      ["SKILL_USED", { characterId: playerId, skillId: "any", cooldownUntilAction: 1 }],
      ["RESOURCE_CONSUMED", { characterId: playerId, resource: "mp", amount: 1 }],
      ["CHARACTER_ACTION_COMPLETED", { characterId: playerId }],
      ["CHARACTER_RECOVERED", { characterId: playerId, hp: 1 }],
      ["COMBAT_ACTION_TAKEN", { actorId: playerId, round: 1, action: "attack" }],
      ["COMBAT_SESSION_UPDATED", { session: {}, randomState: 1 }],
      ["LOOT_DROPPED", { drop: {} }],
      ["LOOT_CLAIMED", { dropId: "drop", itemIds: [], currencyIds: [] }],
      ["LOOT_DISCARDED", { dropId: "drop" }],
    ];
    for (const [type, payload] of payloads) {
      expect(verifyProposalEvent({ type, actorId: playerId, payload, reason: "伪造系统事件", importance: "B" }, state()).ok, type).toBe(false);
    }
    expect(verifyProposalEvent({ type: "STATUS_EFFECT_ADDED", actorId: playerId,
      payload: { characterId: playerId, effectId: "buff", remainingTurns: 2, attributeBonuses: [{ attribute: "strength", amount: 1000 }] },
      reason: "伪造属性", importance: "B" }, state()).ok).toBe(false);
  });

  it("GOLD_CHANGED：|delta| 超限与 balanceAfter 不符剔除，正常小额通过", () => {
    const over: ProposedEvent = {
      type: "GOLD_CHANGED",
      actorId: playerId,
      payload: { currencyId: goldId, delta: 100000, reason: "AI 慷慨馈赠" },
      reason: "AI 提议",
      importance: "B",
    };
    const r1 = verifyProposalEvent(over, state());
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
    const r2 = verifyProposalEvent(badBalance, state());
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
    expect(verifyProposalEvent(ok, state()).ok).toBe(true);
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
    const bad = verifyProposalEvent(complete, state());
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.reason).toMatch(/任务状态不允许完成/);

    // 阶段只能逐格推进：任务尚未 active
    const stage: ProposedEvent = {
      type: "QUEST_STAGE_CHANGED",
      payload: { questId, fromStage: 0, toStage: 3 },
      reason: "AI 提议跳阶段",
      importance: "A",
    };
    expect(verifyProposalEvent(stage, state()).ok).toBe(false);

    // 合法迁移：available → active
    const accept: ProposedEvent = {
      type: "QUEST_ACCEPTED",
      payload: { questId },
      reason: "AI 提议接任务",
      importance: "A",
    };
    expect(verifyProposalEvent(accept, state()).ok).toBe(true);
  });

  it("maxAiProposedEventsPerTurn：超出批量上限的尾部进 rejected", () => {
    const max = state().world.ruleset.eventLegality.maxAiProposedEventsPerTurn;
    const events = Array.from({ length: max + 2 }, (_, i) => talkEvent(playerId, `话题 ${i}`));
    const { accepted, rejected } = verifyProposalEvents(events, state());
    expect(accepted.length).toBe(max);
    expect(rejected.length).toBe(2);
    expect(rejected[0].reason).toMatch(/上限/);
  });

  it("统一强度：auto 层级事件与 conditional 同样受可行动性守卫约束（不再按层级降级）", async () => {
    const deadNpcId = await spawnDeadNpc();
    const stateNow = state();
    // CHARACTER_TALKED = auto：行动角色已亡 → 剔除（修前该层级只查引用，会放行）
    const autoEvent = talkEvent(deadNpcId);
    // ITEM_ACQUIRED = conditional：行动角色已亡 → 剔除
    const conditionalEvent: ProposedEvent = {
      type: "ITEM_ACQUIRED",
      actorId: deadNpcId,
      payload: { itemId: potionId, quantity: 1 },
      reason: "AI 提议给药水",
      importance: "A",
    };

    const { accepted, rejected } = verifyProposalEvents([autoEvent, conditionalEvent], stateNow);
    expect(accepted).toHaveLength(0);
    expect(rejected.map((r) => r.event.type)).toEqual(["CHARACTER_TALKED", "ITEM_ACQUIRED"]);
    for (const r of rejected) expect(r.reason).toMatch(/已死亡|无法行动/);
  });

  it("P0 回归：auto 层级的权威状态事件（世界时间 / 等级）同样过类型守卫", () => {
    const stateNow = state();
    // 先把时间推进到可回退的位置（走归约层的合法推进，避开起始时间为 0 的边界）
    const base = stateNow.worldTime + 600;
    applyEvent(
      stateNow,
      reducerEvent("WORLD_TIME_ADVANCED", { from: stateNow.worldTime, to: base, minutes: 600, reason: "setup" }),
    );
    expect(stateNow.worldTime).toBe(base);

    const player = stateNow.characters.get(playerId)!;
    const jumpTime: ProposedEvent = {
      type: "WORLD_TIME_ADVANCED", // auto 层级
      payload: { from: base, to: base + 999_999, minutes: 999_999, reason: "AI 让时间飞逝" },
      reason: "AI 提议",
      importance: "B",
    };
    const jumpLevel: ProposedEvent = {
      type: "LEVEL_UP", // auto 层级
      actorId: playerId,
      payload: { characterId: playerId, fromLevel: player.level, toLevel: 9999 },
      reason: "AI 提议升级",
      importance: "A",
    };
    const rewind: ProposedEvent = {
      type: "WORLD_TIME_ADVANCED",
      payload: { from: base, to: base - 500, minutes: -500, reason: "AI 让时间倒流" },
      reason: "AI 提议",
      importance: "B",
    };

    const { accepted, rejected } = verifyProposalEvents([jumpTime, jumpLevel, rewind], stateNow);
    expect(accepted).toHaveLength(0);
    expect(rejected).toHaveLength(3);
    expect(rejected[0].reason).toMatch(/时间推进超限/);
    // 等级超上限现在会钳制到上限，随后被「经验门槛」拦下（两者都是正确拒绝）
    expect(rejected[1].reason).toMatch(/经验不足|等级上限/);
    expect(rejected[2].reason).toMatch(/不能回退/);
  });

  it("P0 回归：合法的时间推进与升级提议不被误伤", () => {
    const stateNow = state();
    // 给足经验（经验门槛由世界 expRequired 公式决定）
    const player = stateNow.characters.get(playerId)!;
    player.experience = 1_000_000;
    const okTime: ProposedEvent = {
      type: "WORLD_TIME_ADVANCED",
      payload: { from: stateNow.worldTime, to: stateNow.worldTime + 120, minutes: 120, reason: "休息两小时" },
      reason: "AI 提议",
      importance: "B",
    };
    const okLevel: ProposedEvent = {
      type: "LEVEL_UP",
      actorId: playerId,
      payload: { characterId: playerId, fromLevel: player.level, toLevel: player.level + 1 },
      reason: "AI 提议升级",
      importance: "A",
    };
    const { accepted, rejected } = verifyProposalEvents([okTime, okLevel], stateNow);
    expect(rejected).toHaveLength(0);
    expect(accepted.map((e) => e.type)).toEqual(["WORLD_TIME_ADVANCED", "LEVEL_UP"]);
  });

  it("P0 回归：系统内部事件（周任务刷新/接取/到期）一律拒绝 AI 提议", () => {
    const questId = world.quests[0].id; // 引用真实任务，确保走的是「系统事件」守卫而非引用检查
    const events: ProposedEvent[] = [
      { type: "WEEKLY_QUESTS_ROLLED", payload: { weekIndex: 1, fromWeekIndex: 0, expiresAtWorldTime: 9999, questIds: [], expiredIds: [] }, reason: "AI 提议", importance: "A" },
      { type: "WEEKLY_QUEST_ASSIGNED", payload: { questId, weekIndex: 1, expiresAtWorldTime: 9999, definition: {} }, reason: "AI 提议", importance: "A" },
      { type: "WEEKLY_QUEST_EXPIRED", payload: { questId, weekIndex: 1, reason: "x" }, reason: "AI 提议", importance: "B" },
    ];
    const { accepted, rejected } = verifyProposalEvents(events, state());
    expect(accepted).toHaveLength(0);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) expect(r.reason).toMatch(/系统事件不可由 AI 提议/);
  });

  it("P0 回归：任务目标进度不可回退、不可超过所需", () => {
    const stateNow = state();
    const questId = world.quests[0].id;
    applyEvent(stateNow, reducerEvent("QUEST_ACCEPTED", { questId }));
    const quest = stateNow.quests.get(questId)!;
    const objective = quest.objectives[0];
    expect(objective).toBeDefined();
    const overshoot: ProposedEvent = {
      type: "QUEST_OBJECTIVE_PROGRESS",
      payload: { questId, objectiveId: objective.objectiveId, current: objective.required + 99 },
      reason: "AI 直接推满",
      importance: "B",
    };
    const back: ProposedEvent = {
      type: "QUEST_OBJECTIVE_PROGRESS",
      payload: { questId, objectiveId: objective.objectiveId, current: -1 },
      reason: "AI 乱填",
      importance: "B",
    };
    const ok: ProposedEvent = {
      type: "QUEST_OBJECTIVE_PROGRESS",
      payload: { questId, objectiveId: objective.objectiveId, current: objective.required },
      reason: "AI 推进目标",
      importance: "B",
    };
    expect(verifyProposalEvent(overshoot, stateNow).ok).toBe(false);
    expect(verifyProposalEvent(back, stateNow).ok).toBe(false);
    expect(verifyProposalEvent(ok, stateNow).ok).toBe(true);
  });

  it("P1-1：装/卸装备的实例引用与归属守卫（防凭空造物）", () => {
    const stateNow = state();
    const charm = world.items.find((i) => i.equipSlot)!;
    const slot = charm.equipSlot!;
    // 唯一合法来源：走归约层发一件真装备
    applyEvent(
      stateNow,
      reducerEvent("ITEM_ACQUIRED", { itemId: charm.id, quantity: 1, instanceId: "inst-charm" }, playerId),
    );
    expect(stateNow.itemInstances.get("inst-charm")?.ownerId).toBe(playerId);

    // ① 凭空造物：实例不存在 → 引用层剔除
    const ghost: ProposedEvent = {
      type: "ITEM_UNEQUIPPED",
      actorId: playerId,
      payload: { instanceId: "ghost-1", itemId: charm.id, slot },
      reason: "AI 凭空塞背包",
      importance: "B",
    };
    const ghostResult = verifyProposalEvent(ghost, stateNow);
    expect(ghostResult.ok).toBe(false);

    // ② 实例存在但该槽位并未装备 → 类型守卫剔除（不能借「卸下」复制物品）
    const fakeUnequip: ProposedEvent = {
      type: "ITEM_UNEQUIPPED",
      actorId: playerId,
      payload: { instanceId: "inst-charm", itemId: charm.id, slot },
      reason: "AI 未装备就卸下",
      importance: "B",
    };
    const unequipFail = verifyProposalEvent(fakeUnequip, stateNow);
    expect(unequipFail.ok).toBe(false);
    expect(!unequipFail.ok && unequipFail.reason).toMatch(/该槽位未装备此物品/);

    // ③ 槽位与物品定义不符 → 剔除
    const wrongSlot: ProposedEvent = {
      type: "ITEM_EQUIPPED",
      actorId: playerId,
      payload: { instanceId: "inst-charm", itemId: charm.id, slot: "weapon" },
      reason: "AI 装错槽位",
      importance: "B",
    };
    const slotFail = verifyProposalEvent(wrongSlot, stateNow);
    expect(slotFail.ok).toBe(false);
    expect(!slotFail.ok && slotFail.reason).toMatch(/装备槽位与物品定义不符/);

    // ④ 合法装备 → 通过；落地后合法卸下 → 通过
    const equip: ProposedEvent = {
      type: "ITEM_EQUIPPED",
      actorId: playerId,
      payload: { instanceId: "inst-charm", itemId: charm.id, slot },
      reason: "AI 提议装备",
      importance: "B",
    };
    expect(verifyProposalEvent(equip, stateNow).ok).toBe(true);
    applyEvent(stateNow, reducerEvent("ITEM_EQUIPPED", { instanceId: "inst-charm", itemId: charm.id, slot }, playerId));
    expect(stateNow.characters.get(playerId)!.equipment[slot]).toBe("inst-charm");
    const unequip: ProposedEvent = {
      type: "ITEM_UNEQUIPPED",
      actorId: playerId,
      payload: { instanceId: "inst-charm", itemId: charm.id, slot },
      reason: "AI 提议卸下",
      importance: "B",
    };
    expect(verifyProposalEvent(unequip, stateNow).ok).toBe(true);
  });

  it("P1-1：消耗物品超过背包数量被拒（不再等到归约层抛错整批丢弃）", () => {
    const stateNow = state();
    const owned = (stateNow.characters.get(playerId)!.inventory ?? [])
      .filter((s) => s.itemId === potionId)
      .reduce((sum, s) => sum + s.quantity, 0);
    const over: ProposedEvent = {
      type: "ITEM_CONSUMED",
      actorId: playerId,
      payload: { itemId: potionId, quantity: owned + 5 },
      reason: "AI 无中生有",
      importance: "B",
    };
    const result = verifyProposalEvent(over, stateNow);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.reason).toMatch(/数量不足/);
  });

  it("P0 回归：归约层钳制——世界时间不回退、等级不超上限", () => {
    const stateNow = state();
    const before = stateNow.worldTime;
    const player = stateNow.characters.get(playerId)!;
    const cap = stateNow.world.ruleset.formulas.levelCap;

    applyEvent(
      stateNow,
      reducerEvent("WORLD_TIME_ADVANCED", { from: before, to: Math.max(0, before - 500), minutes: -500, reason: "伪造" }),
    );
    expect(stateNow.worldTime).toBe(before);

    applyEvent(stateNow, reducerEvent("LEVEL_UP", { characterId: playerId, toLevel: 9999 }, playerId));
    expect(stateNow.characters.get(playerId)!.level).toBe(cap);
  });

  it("隐藏类提议：aiMayProposeHiddenEvents === false 时拒绝 NPC_LEARNED_FACT", () => {
    const hidden: ProposedEvent = {
      type: "NPC_LEARNED_FACT",
      payload: { npcId: playerId, factId: "secret-lighthouse", sourceEventId: "evt-1" },
      reason: "AI 幕后获知",
      importance: "A",
    };
    // 默认允许 → 通过
    expect(verifyProposalEvent(hidden, state()).ok).toBe(true);
    // 世界规则关闭后 → 剔除
    state().world.ruleset.eventLegality.aiMayProposeHiddenEvents = false;
    const result = verifyProposalEvent(hidden, state());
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
    expect(verifyProposalEvent(hitDead, stateNow).ok).toBe(false);

    // 伤害超过上限（maxHp 比例上限与攻击公式上界取大）→ 钳制到上界后接受（宽进严出，返回副本不修改入参）
    const target = stateNow.characters.get(playerId)!;
    const nuke: ProposedEvent = {
      type: "DAMAGE_APPLIED",
      actorId: playerId,
      targetIds: [playerId],
      payload: { targetId: playerId, amount: target.maxHp * 50, damageType: "天罚", crit: true, hpAfter: 0 },
      reason: "AI 提议",
      importance: "B",
    };
    const nukeResult = verifyProposalEvent(nuke, stateNow);
    expect(nukeResult.ok).toBe(true);
    // 入参不被修改，钳制后的值在 patchedEvent 中
    expect(Number(nuke.payload.amount)).toBe(target.maxHp * 50);
    expect(nukeResult.ok && nukeResult.patchedEvent).toBeDefined();
    expect(Number(nukeResult.ok && nukeResult.patchedEvent!.payload.amount)).toBeLessThanOrEqual(target.maxHp);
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

  it("RELATION_CHANGED：delta 超出单条上限（MAX_RELATION_DELTA）被钳制后接受", () => {
    const over: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, dimension: "trust", delta: 21 },
      reason: "AI 一步刷满信任",
      importance: "A",
    };
    const result = verifyProposalEvent(over, state());
    expect(result.ok).toBe(true);
    // 入参不被修改，钳制后的值在 patchedEvent 中
    expect(Number(over.payload.delta)).toBe(21);
    expect(result.ok && result.patchedEvent).toBeDefined();
    expect(Number(result.ok && result.patchedEvent!.payload.delta)).toBe(20);
  });

  it("RELATION_CHANGED：dimension 非法被拒", () => {
    const bad: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, dimension: "patience", delta: 5 },
      reason: "AI 编造维度",
      importance: "A",
    };
    const result = verifyProposalEvent(bad, state());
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
    const result = verifyProposalEvent(self, state());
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
    expect(verifyProposalEvent(ok, state()).ok).toBe(true);
  });

  it("FAVORABILITY_CHANGED：delta 超出单条上限被钳制后接受", () => {
    const over: ProposedEvent = {
      type: "FAVORABILITY_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, delta: -21 },
      reason: "AI 一步打崩好感",
      importance: "A",
    };
    const result = verifyProposalEvent(over, state());
    expect(result.ok).toBe(true);
    // 入参不被修改，钳制后的值在 patchedEvent 中
    expect(Number(over.payload.delta)).toBe(-21);
    expect(result.ok && result.patchedEvent).toBeDefined();
    expect(Number(result.ok && result.patchedEvent!.payload.delta)).toBe(-20);
  });

  it("FAVORABILITY_CHANGED：delta 非有限数被拒", () => {
    const bad: ProposedEvent = {
      type: "FAVORABILITY_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, delta: Number.NaN },
      reason: "AI 幻觉数值",
      importance: "A",
    };
    const result = verifyProposalEvent(bad, state());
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
    const result = verifyProposalEvent(self, state());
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
    expect(verifyProposalEvent(ok, state()).ok).toBe(true);
  });
});
