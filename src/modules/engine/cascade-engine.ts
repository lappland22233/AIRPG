/**
 * 临界点蝴蝶效应级联引擎 (Tipping-Point Cascade Engine)。
 *
 * 监听因果链事件，当势力敌意、宏观张力突破临界阈值时，自动触发质变级联事件：
 * 1. 阵营宣战 (FACTION_WAR_DECLARED)
 * 2. 城镇状态恶化/封城 (LOCATION_STATE_CHANGED)
 * 3. 居民逃难避险迁徙 (NPC_RELOCATED)
 */

import type { ProposedEvent } from "@/types";
import type { GameState } from "./game-state";

export const FACTION_WAR_THRESHOLD = -60;

/**
 * 派生级联事件（挂载于回合管道的 deriveAll）：
 * 每次派生回合检查是否因关系骤降跨过临界阈值而触发派系战争与生态连锁。
 */
export function deriveCascadeEvents(
  state: GameState,
  occurredEvents: ProposedEvent[],
): ProposedEvent[] {
  const events: ProposedEvent[] = [];

  // 1. 检查是否有 FACTION_REPUTATION_CHANGED 事件触碰临界阈值
  const reputationChanged = occurredEvents.filter((e) => e.type === "FACTION_REPUTATION_CHANGED");
  if (reputationChanged.length === 0) return events;

  for (const repEvent of reputationChanged) {
    const factionId = String(repEvent.payload.factionId ?? "");
    const currentRelation = state.factionRelations[factionId] ?? 0;

    if (currentRelation <= FACTION_WAR_THRESHOLD) {
      // 检查该阵营是否已经在交战中
      const isAlreadyAtWar = (state.activeWars ?? []).some(
        (w) => w.factionAId === factionId || w.factionBId === factionId,
      );
      if (isAlreadyAtWar) continue;

      // 寻找对立阵营（取另一个登记在册的势力）
      const otherFaction = state.world.factions.find((f) => f.id !== factionId);
      if (!otherFaction) continue;

      // 寻找交界处或前线地点
      const frontierLocation = state.world.locations.find(
        (l) => l.type === "wilderness" || l.type === "town",
      );
      const frontierLocId = frontierLocation?.id ?? state.world.locations[0].id;

      // 触发 FACTION_WAR_DECLARED
      events.push({
        type: "FACTION_WAR_DECLARED",
        actorId: factionId,
        targetIds: [otherFaction.id],
        payload: {
          factionAId: factionId,
          factionBId: otherFaction.id,
          battlegroundLocationId: frontierLocId,
          reason: `势力敌意突破临界点（当前关系：${currentRelation} <= ${FACTION_WAR_THRESHOLD}），双方决裂宣战！`,
        },
        reason: "势力关系破裂引发派系战争",
        importance: "S",
      });

      // 触发战区 LOCATION_STATE_CHANGED（戒严封锁，物价涨 3 倍，行进时间翻倍）
      events.push({
        type: "LOCATION_STATE_CHANGED",
        actorId: factionId,
        targetIds: [frontierLocId],
        payload: {
          locationId: frontierLocId,
          previousState: state.locationRuntime.get(frontierLocId)?.status ?? "normal",
          newState: "quarantined",
          priceMultiplier: 3,
          travelTimeMultiplier: 2,
          reason: "阵营战争爆发导致边境哨卡全面戒严，商路切断，城中物资匮乏物价暴涨！",
        },
        reason: "战区陷入全面戒严封锁",
        importance: "A",
      });

      // 触发战区内非队伍平民 NPC 逃难迁徙 (NPC_RELOCATED；商户留守并坐地起价)
      const safeLocation = state.world.locations.find((l) => l.id !== frontierLocId) ?? frontierLocation;
      if (safeLocation && safeLocation.id !== frontierLocId) {
        for (const character of state.characters.values()) {
          if (
            character.kind === "npc" &&
            character.alive &&
            character.locationId === frontierLocId &&
            !character.name.includes("商") &&
            !character.name.includes("店") &&
            !state.party.includes(character.id)
          ) {
            events.push({
              type: "NPC_RELOCATED",
              actorId: character.id,
              targetIds: [safeLocation.id],
              payload: {
                characterId: character.id,
                fromLocationId: frontierLocId,
                toLocationId: safeLocation.id,
                reason: `${character.name} 为躲避战乱与封锁，举家迁往 ${safeLocation.name}`,
              },
              reason: "躲避战火逃难迁徙",
              importance: "B",
            });
            break; // 每次宣战至少迁移一名标志性代表 NPC，避免派生风暴
          }
        }
      }
    }
  }

  return events;
}
