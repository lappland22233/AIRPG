/**
 * 信任规则单元测试。
 *
 * 覆盖：完成任务 +TRUST_PER_QUEST（15，显式 rewardGiverNpcId / 缺省回退 relatedCharacters[0]）、
 * 无发放者不产信任事件、对话 +TRUST_PER_DIALOGUE（1）、trust >= DIALOGUE_TRUST_CEILING（40）
 * 后对话不再提升信任、AI 提议 RELATION_CHANGED 通道不受天花板限制（可超过 40）。
 * 方向约定：subjectId = NPC（持有关系方），targetId = 玩家（与 talk 行动一致）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { applyEvent, applyEvents, type GameState } from "@/modules/engine/game-state";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { deriveQuestEvents } from "@/modules/engine/quest-engine";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { DIALOGUE_TRUST_CEILING, TRUST_PER_DIALOGUE, TRUST_PER_QUEST } from "@/modules/relations/favorability";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, ProposedEvent, QuestDefinition, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let npcId: string;

/** 当前权威状态 */
function state(): GameState {
  return runtime.getState();
}

/** 构造 GameEvent（归约入口 applyEvent/applyEvents 需要完整事件结构；actorId 必须随行） */
function gameEvent(type: string, payload: Record<string, unknown>, actorId?: string): GameEvent {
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

/** NPC → 玩家 的信任值（缺省 0） */
function trustOfNpc(): number {
  return state().characters.get(npcId)!.relationships[playerId]?.dimensions.trust ?? 0;
}

/** 直接给 NPC → 玩家 的信任加 delta（归约层只做 ±100 clamp，天花板是对话行动的策略） */
function addTrust(delta: number): void {
  applyEvent(state(), gameEvent("RELATION_CHANGED", { subjectId: npcId, targetId: playerId, dimension: "trust", delta }));
}

/**
 * 让主任务可立即完成并推进到「进行中」：
 * 成功/失败条件清空（空成功条件 = 恒真），发放者按参数配置。
 */
function makeMainQuestCompletable(opts: { rewardGiverNpcId?: string; relatedCharacters?: string[] }): QuestDefinition {
  const def = state().world.quests[0];
  def.successConditions = [];
  def.failureConditions = [];
  delete def.rewardGiverNpcId;
  if (opts.rewardGiverNpcId) def.rewardGiverNpcId = opts.rewardGiverNpcId;
  def.relatedCharacters = opts.relatedCharacters ?? [];
  applyEvent(state(), gameEvent("QUEST_ACCEPTED", { questId: def.id }));
  return def;
}

describe("信任规则：任务与对话", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    // 派生周任务的随机奖励/信任会扰动本组用例的精确断言（周任务另有专项测试），此处关闭
    if (world.ruleset.time.weekly) world.ruleset.time.weekly.enabled = false;
    npcId = world.npcs![0].id;
    world.npcs![0].locationId = world.locations.find((location) => location.discoveredByDefault)?.id ?? world.locations[0].id;
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    const player = runtime.getPlayer()!;
    const npc = createNpcCharacter(world, runtime.timelineId, {
      id: "npc-trust-test",
      name: "信任测试者",
      locationId: player.locationId,
    });
    await runtime.spawnCharacter(npc);
    npcId = npc.id;
  });

  it("完成任务 +15：显式 rewardGiverNpcId 发放者赢得信任", () => {
    const def = makeMainQuestCompletable({ rewardGiverNpcId: npcId });

    const derived = deriveQuestEvents(state(), []);
    expect(derived.map((e) => e.type)).toContain("QUEST_COMPLETED");
    const relation = derived.find((e) => e.type === "RELATION_CHANGED")!;
    expect(relation.payload).toMatchObject({
      subjectId: npcId,
      targetId: playerId,
      dimension: "trust",
      delta: TRUST_PER_QUEST,
    });
    expect(relation.reason).toContain("完成任务，赢得信任");

    // 归约后信任落地为 +15
    applyEvents(state(), derived.map((p) => gameEvent(p.type, p.payload, p.actorId)));
    expect(trustOfNpc()).toBe(TRUST_PER_QUEST);
    expect(def.rewardGiverNpcId).toBe(npcId);
  });

  it("完成任务 +15：缺省回退 relatedCharacters[0] 作为发放者", () => {
    makeMainQuestCompletable({ relatedCharacters: [npcId] });

    const derived = deriveQuestEvents(state(), []);
    const relation = derived.find((e) => e.type === "RELATION_CHANGED")!;
    expect(relation.payload).toMatchObject({ subjectId: npcId, targetId: playerId, delta: TRUST_PER_QUEST });

    applyEvents(state(), derived.map((p) => gameEvent(p.type, p.payload, p.actorId)));
    expect(trustOfNpc()).toBe(TRUST_PER_QUEST);
  });

  it("无发放者不产信任事件：rewardGiverNpcId 与 relatedCharacters 均缺省", () => {
    makeMainQuestCompletable({});

    const derived = deriveQuestEvents(state(), []);
    // 任务照常完成，但没有 RELATION_CHANGED
    expect(derived.map((e) => e.type)).toContain("QUEST_COMPLETED");
    expect(derived.some((e) => e.type === "RELATION_CHANGED")).toBe(false);
  });

  it("对话 +1：talk 行动小幅提升 NPC 对玩家的信任", async () => {
    const result = await runtime.submit({
      type: "talk",
      actorId: playerId,
      targetIds: [npcId],
      parameters: { topic: "雾里的传闻" },
    });

    const relation = result.events.find((e) => e.type === "RELATION_CHANGED");
    expect(relation?.payload).toMatchObject({
      subjectId: npcId,
      targetId: playerId,
      dimension: "trust",
      delta: TRUST_PER_DIALOGUE,
    });
    expect(trustOfNpc()).toBe(TRUST_PER_DIALOGUE);
  });

  it("trust >= 40（对话天花板）后对话不再提升信任", async () => {
    addTrust(DIALOGUE_TRUST_CEILING);
    expect(trustOfNpc()).toBe(DIALOGUE_TRUST_CEILING);

    const result = await runtime.submit({
      type: "talk",
      actorId: playerId,
      targetIds: [npcId],
      parameters: { topic: "继续闲聊" },
    });

    // 对话本身仍发生，但不再产生 RELATION_CHANGED
    expect(result.events.some((e) => e.type === "CHARACTER_TALKED")).toBe(true);
    expect(result.events.some((e) => e.type === "RELATION_CHANGED")).toBe(false);
    expect(trustOfNpc()).toBe(DIALOGUE_TRUST_CEILING);
  });

  it("AI 提议 RELATION_CHANGED 通道不受对话天花板限制，可超过 40", async () => {
    addTrust(DIALOGUE_TRUST_CEILING);

    const proposal: ProposedEvent = {
      type: "RELATION_CHANGED",
      payload: { subjectId: npcId, targetId: playerId, dimension: "trust", delta: 5 },
      reason: "AI 判定关系升温",
      importance: "A",
    };
    // 复核通过（40 之上仍放行——上限只约束幅度，不约束绝对值）
    const verdict = verifyProposalEvent(proposal, state());
    expect(verdict.ok).toBe(true);

    await runtime.submitProposals({
      actionId: `ai-prop-${uuid()}`,
      turnId: `turn-${uuid()}`,
      events: [proposal],
    });
    expect(trustOfNpc()).toBe(DIALOGUE_TRUST_CEILING + 5);
  });
});
