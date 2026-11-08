/**
 * 零 Token 消耗场外区域确定性自律演化引擎 (Deterministic World Ticking Engine)。
 *
 * 在世界时间推移时（单次或跨度达到 360 分钟 / 6 小时），
 * 100% 由纯数学规则驱动，无需发起任何网络请求或大模型调用：
 * 1. 移动商队与巡逻队沿商路拓扑自律推进 (NPC_MOVED)
 * 2. 未接取的即兴动态委托超时自然废弃或转接 (QUEST_FAILED)
 * 3. 宏观势力影响力与地盘资源微调
 */

import type { ProposedEvent } from "@/types";
import type { GameState } from "./game-state";

/** 场外演化基本节拍间隔（分钟，6 小时） */
export const WORLD_TICKING_INTERVAL = 360;

/** 动态未接委托过期阈值（分钟，5 个游戏日） */
export const UNACCEPTED_QUEST_EXPIRATION_MINUTES = 7200;

export function deriveWorldTickingEvents(
  state: GameState,
  previousWorldTime: number,
): ProposedEvent[] {
  const events: ProposedEvent[] = [];

  // 判断是否跨越了至少一个演化周期
  const prevTick = Math.floor(previousWorldTime / WORLD_TICKING_INTERVAL);
  const curTick = Math.floor(state.worldTime / WORLD_TICKING_INTERVAL);
  if (curTick <= prevTick) return events;

  // 1. VIP NPC 沿路线经商与巡逻自律位移
  for (const character of state.characters.values()) {
    if (character.kind !== "npc" || !character.alive || state.party.includes(character.id)) continue;
    if (!character.patrolRoute || character.patrolRoute.length < 2) continue;

    // 依世界时间确定当前应当处于的航点
    const waypointIndex = curTick % character.patrolRoute.length;
    const targetLocId = character.patrolRoute[waypointIndex];

    if (targetLocId !== character.locationId && state.world.locations.some((l) => l.id === targetLocId)) {
      const targetLoc = state.world.locations.find((l) => l.id === targetLocId);
      events.push({
        type: "NPC_MOVED",
        actorId: character.id,
        targetIds: [targetLocId],
        payload: {
          characterId: character.id,
          fromLocationId: character.locationId,
          toLocationId: targetLocId,
          reason: `场外巡逻经商：抵达 ${targetLoc?.name ?? targetLocId}`,
        },
        reason: "VIP 场外自律巡逻位移",
        importance: "C",
      });
    }
  }

  // 2. 未接取的即兴动态任务生命周期演变（超时自然废弃）
  for (const quest of state.quests.values()) {
    if (quest.status !== "available" || quest.type !== "side") continue;
    // 仅针对未接取的即兴动态委托（由 QUEST_ADDED 动态生成，或标记为 emergent/bounty）
    const isDynamic =
      state.dynamicQuests?.some((dq) => dq.id === quest.id) ||
      (quest as any).category === "emergent" ||
      (quest as any).category === "bounty" ||
      quest.id.startsWith("dyn-quest-") ||
      quest.id.startsWith("quest-bounty-");
    if (!isDynamic) continue;

    const age = state.worldTime - quest.createdAt;
    if (age >= UNACCEPTED_QUEST_EXPIRATION_MINUTES) {
      events.push({
        type: "QUEST_FAILED",
        actorId: quest.id,
        targetIds: [],
        payload: {
          questId: quest.id,
          reason: "委托发布已逾期数日无人承接，已被其他佣兵小队完成或正式撤除",
        },
        reason: "未接动态任务自然过期演变",
        importance: "B",
      });
    }
  }

  return events;
}
