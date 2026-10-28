/**
 * 队伍系统：
 * - 招募（必须在场、存活、未入队、未满员），离队，召唤（只有队友可被召唤，起点不在身边）
 * - 队伍随玩家移动（归约期同步）、参与战斗（同地点的存活队友）
 * - 队伍状态随快照/序列化持久化，重放一致
 * - AI 提议同样受守卫约束（异地招募、非队友召唤、满员）
 */

import { beforeEach, describe, expect, it } from "vitest";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { deserializeState, serializeState } from "@/modules/engine/game-state";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { normalizeForCompare, resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import type { CharacterState, ProposedEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let homeId: string;
let otherId: string;

async function spawnNpc(name: string, locationId: string): Promise<CharacterState> {
  const npc = createNpcCharacter(world, runtime.timelineId, { name, locationId });
  await runtime.spawnCharacter(npc);
  return npc;
}

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
  runtime = await startTemplateWorld(world);
  playerId = runtime.getPlayer()!.id;
  homeId = runtime.getPlayer()!.locationId;
  otherId = world.locations.find((l) => l.id !== homeId)!.id;
});

describe("招募 / 离队 / 召唤", () => {
  it("招募同地点 NPC：入队 + 信任提升；重复招募与异地招募被拒", async () => {
    const ally = await spawnNpc("拾荒少年", homeId);
    const result = await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });
    expect(result.committed).toBe(true);
    expect(runtime.getState().party).toEqual([ally.id]);
    expect(result.events.map((e) => e.type)).toContain("COMPANION_RECRUITED");
    expect(result.events.some((e) => e.type === "RELATION_CHANGED")).toBe(true);

    // 重复招募 → 拒绝
    await expect(
      runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } }),
    ).rejects.toThrow(/已在队伍中/);

    // 异地 NPC → 拒绝
    const far = await spawnNpc("远方旅人", otherId);
    await expect(
      runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: far.id } }),
    ).rejects.toThrow(/不在当前地点/);
    expect(runtime.getState().party).toEqual([ally.id]);
  });

  it("召唤：把队友从别处唤到身边并推进时间；不在队伍中或已在身边时被拒", async () => {
    const ally = await spawnNpc("搭档", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });

    // 队友先被送到别处（模拟走散）：直接改权威状态会让重放不一致，这里用一次移动把它留在原地
    // —— 走真实路径：玩家先移动到别处，队友跟随；再让队友「掉队」不现实，于是改用召唤前的检查分支：
    // 已在身边 → 拒绝
    await expect(
      runtime.submit({ type: "summon_companion", actorId: playerId, parameters: { characterId: ally.id } }),
    ).rejects.toThrow(/已在你身边/);

    // 用事件把队友挪到别处（等价于剧情中走散），再召唤
    await runtime.submitProposals({
      actionId: "ai-prop-npc-move",
      turnId: "turn-scatter",
      events: [
        {
          type: "PLAYER_MOVED",
          actorId: ally.id,
          payload: { fromLocationId: homeId, toLocationId: otherId, travelMinutes: 10 },
          reason: "NPC 独自离开",
          importance: "C",
        },
      ],
    });
    expect(runtime.getState().characters.get(ally.id)!.locationId).toBe(otherId);

    const before = runtime.getState().worldTime;
    const summoned = await runtime.submit({
      type: "summon_companion",
      actorId: playerId,
      parameters: { characterId: ally.id, minutes: 20, mode: "吹口哨" },
    });
    expect(summoned.committed).toBe(true);
    expect(summoned.events.map((e) => e.type)).toContain("COMPANION_SUMMONED");
    expect(runtime.getState().characters.get(ally.id)!.locationId).toBe(homeId);
    expect(runtime.getState().worldTime).toBeGreaterThan(before);

    // 未入队者不能召唤
    const stranger = await spawnNpc("陌生人", homeId);
    await expect(
      runtime.submit({ type: "summon_companion", actorId: playerId, parameters: { characterId: stranger.id } }),
    ).rejects.toThrow(/不在队伍中/);
  });

  it("离队：移出队伍且不改变其所在地点", async () => {
    const ally = await spawnNpc("老练猎人", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });
    const dismissed = await runtime.submit({ type: "dismiss_companion", actorId: playerId, parameters: { characterId: ally.id } });
    expect(dismissed.events.map((e) => e.type)).toContain("COMPANION_DISMISSED");
    expect(runtime.getState().party).toEqual([]);
    expect(runtime.getState().characters.get(ally.id)!.locationId).toBe(homeId);
  });
});

describe("队伍跟随与战斗参战", () => {
  it("玩家移动时队友同行，且重载后状态一致（归约期同步不破坏重放）", async () => {
    const ally = await spawnNpc("同行者", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });

    const moved = await runtime.submit({ type: "move", actorId: playerId, parameters: { toLocationId: otherId } });
    expect(moved.committed).toBe(true);
    expect(runtime.getPlayer()!.locationId).toBe(otherId);
    expect(runtime.getState().characters.get(ally.id)!.locationId).toBe(otherId);

    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.getState().party).toEqual([ally.id]);
    expect(reloaded!.getState().characters.get(ally.id)!.locationId).toBe(otherId);
    // uuid 与墙上时钟先归一化（runtime 的 locationRuntime.id 每次生成，见 normalizeForCompare 注释）
    expect(normalizeForCompare(reloaded!.serialize())).toEqual(normalizeForCompare(runtime.serialize()));
  });

  it("同地点的存活队友参与战斗（在别处的队友来不及赶到）", async () => {
    const ally = await spawnNpc("护卫", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });
    const farAlly = await spawnNpc("留守者", otherId);
    await runtime.submitProposals({
      actionId: "ai-prop-recruit-far",
      turnId: "turn-far",
      events: [
        {
          type: "COMPANION_RECRUITED",
          actorId: playerId,
          payload: { characterId: farAlly.id, reason: "远程加入" },
          reason: "AI 提议",
          importance: "A",
        },
      ],
    }).catch(() => undefined); // 异地招募会被守卫剔除，这里只关心队伍成员集合
    const enemy = await spawnNpc("袭击者", homeId);
    const result = await runtime.startCombat([enemy.id]);
    expect(result.committed).toBe(true);
    const participants = runtime.getCombat()!.participants.map((p) => p.characterId);
    expect(participants).toContain(playerId);
    expect(participants).toContain(ally.id);
  });

  it("可以独自对阵多个在场对手，队伍成员不被隐式带入", async () => {
    const ally = await spawnNpc("护卫", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });
    const first = await spawnNpc("对手一", homeId);
    const second = await spawnNpc("对手二", homeId);
    await runtime.startCombat([first.id, second.id], { mode: "sparring", includeAllies: false });
    const combat = runtime.getCombat()!;
    expect(combat.participants.filter(p => p.side === "party").map(p => p.characterId)).toEqual([playerId]);
    expect(combat.participants.filter(p => p.side === "enemy").map(p => p.characterId)).toEqual([first.id, second.id]);
    expect(combat.mode).toBe("sparring");
    expect((await GameRuntime.load(world.id, runtime.timelineId))!.getCombat()?.participants).toEqual(combat.participants);
  });

  it("可以与队友比试，队友只属于对方阵营；不能对队友发起生死战", async () => {
    const ally = await spawnNpc("护卫", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });
    await expect(runtime.startCombat([ally.id], { mode: "lethal" })).rejects.toThrow(/只有点到为止/);
    await runtime.startCombat([ally.id], { mode: "sparring" });
    const combat = runtime.getCombat()!;
    expect(combat.participants.filter(p => p.characterId === ally.id)).toEqual([expect.objectContaining({ side: "enemy" })]);
    expect(runtime.getState().party).toContain(ally.id);
    const reloaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    expect(reloaded.getCombat()?.participants).toEqual(combat.participants);
    expect(reloaded.getState().party).toContain(ally.id);
  });
});

describe("AI 提议守卫与持久化", () => {
  it("守卫：异地招募 / 非队友召唤 / 满员 / 招募自己 都被剔除", async () => {
    const far = await spawnNpc("远客", otherId);
    // 注意：spawnCharacter 会换掉运行时状态引用，必须在生成角色之后再取快照
    const state = runtime.getState();

    const away: ProposedEvent = {
      type: "COMPANION_RECRUITED",
      actorId: playerId,
      payload: { characterId: far.id },
      reason: "AI 提议",
      importance: "A",
    };
    const result1 = verifyProposalEvent(away, state);
    expect(result1.ok).toBe(false);
    expect(!result1.ok && result1.reason).toMatch(/不在 .* 所在的地点/);

    const summonStranger: ProposedEvent = {
      type: "COMPANION_SUMMONED",
      actorId: playerId,
      payload: { characterId: far.id, minutes: 10 },
      reason: "AI 提议",
      importance: "B",
    };
    const result2 = verifyProposalEvent(summonStranger, state);
    expect(result2.ok).toBe(false);
    expect(!result2.ok && result2.reason).toMatch(/不在队伍中/);

    const self: ProposedEvent = {
      type: "COMPANION_RECRUITED",
      actorId: playerId,
      payload: { characterId: playerId },
      reason: "AI 提议",
      importance: "A",
    };
    expect(verifyProposalEvent(self, state).ok).toBe(false);

    // 满员：直接构造 8 人队伍后拒绝新人（仍用最新状态快照）
    const near = await spawnNpc("新人", homeId);
    const fullState = runtime.getState();
    fullState.party = Array.from({ length: 8 }, (_, i) => `member-${i}`);
    const full: ProposedEvent = {
      type: "COMPANION_RECRUITED",
      actorId: playerId,
      payload: { characterId: near.id },
      reason: "AI 提议",
      importance: "A",
    };
    const result3 = verifyProposalEvent(full, fullState);
    expect(result3.ok).toBe(false);
    expect(!result3.ok && result3.reason).toMatch(/队伍已满/);
  });

  it("序列化往返：队伍成员随快照保留，旧存档缺字段按空队伍处理", async () => {
    const ally = await spawnNpc("旧识", homeId);
    await runtime.submit({ type: "recruit_companion", actorId: playerId, parameters: { characterId: ally.id } });

    const serialized = serializeState(runtime.getState());
    expect(serialized.party).toEqual([ally.id]);
    const restored = deserializeState(serialized, world, runtime.timelineId);
    expect(restored.party).toEqual([ally.id]);

    const legacy = { ...serialized } as Record<string, unknown>;
    delete legacy.party;
    const restoredLegacy = deserializeState(legacy as never, world, runtime.timelineId);
    expect(restoredLegacy.party).toEqual([]);
  });
});
