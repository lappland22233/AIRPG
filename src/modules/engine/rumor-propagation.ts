/**
 * 流言商路拓扑涟漪扩散引擎 (Rumor Propagation Engine)。
 *
 * 依据世界商路网络 (world.connections) 与世界时间推移，
 * 将未保密的重大传闻沿连接通道按自然天数逐步向相邻城镇地点涟漪扩散：
 * 1. 搜集各地点 NPC 已知的流言 (knowledgeKind: "rumor") 或地点历史传闻
 * 2. 当时间跨越至少 1 个游戏日 (1440 分钟)，传闻沿商道向相邻未获知的据点扩散
 * 3. 产生标准 RUMOR_SPREAD 事件并注入当地 NPC 的 knowledge
 */

import type { ProposedEvent } from "@/types";
import type { GameState } from "./game-state";

/** 流言在相邻商道节点间传播所需的基础世界时间（分钟，即 1 个游戏日） */
export const RUMOR_PROPAGATION_DELAY_MINUTES = 1440;

export function deriveRumorSpreadEvents(
  state: GameState,
  _previousWorldTime: number,
): ProposedEvent[] {
  const events: ProposedEvent[] = [];

  // 1. 建立各地点已知流言集合：
  //    (factId -> Map<locationId, { learnedAt: number; sourceEventId: string }>)
  const rumorsByFact = new Map<string, Map<string, { learnedAt: number; sourceEventId: string }>>();

  // 从地点运行时中搜集 (已扩散记录)
  for (const [locId, rt] of state.locationRuntime.entries()) {
    if (rt.activeRumors) {
      for (const factId of rt.activeRumors) {
        if (!rumorsByFact.has(factId)) rumorsByFact.set(factId, new Map());
        if (!rumorsByFact.get(factId)!.has(locId)) {
          rumorsByFact.get(factId)!.set(locId, { learnedAt: 0, sourceEventId: "" });
        }
      }
    }
  }

  // 从存活 NPC 的 knowledge 中搜集流言
  for (const char of state.characters.values()) {
    if (char.kind !== "npc" || !char.alive || !char.locationId) continue;
    for (const record of char.knowledge ?? []) {
      if (record.knowledgeKind === "rumor" || record.factId.startsWith("rumor_")) {
        if (!rumorsByFact.has(record.factId)) rumorsByFact.set(record.factId, new Map());
        const locMap = rumorsByFact.get(record.factId)!;
        const existing = locMap.get(char.locationId);
        if (!existing || record.learnedAt < existing.learnedAt) {
          locMap.set(char.locationId, {
            learnedAt: record.learnedAt,
            sourceEventId: record.sourceEventId ?? "",
          });
        }
      }
    }
  }

  // 2. 检查流言能否沿连接扩散到相邻未获知地点
  const proposedKeys = new Set<string>();

  for (const [factId, locMap] of rumorsByFact.entries()) {
    for (const [fromLocId, info] of locMap.entries()) {
      // 必须在当前地点发酵/流传至少 1 个游戏日 (1440 分钟)
      if (state.worldTime - info.learnedAt < RUMOR_PROPAGATION_DELAY_MINUTES) {
        continue;
      }

      // 查找所有与 fromLocId 相连的商道地点
      const neighbors = new Set<string>();
      for (const conn of state.world.connections) {
        if (conn.fromId === fromLocId) {
          neighbors.add(conn.toId);
        } else if (conn.bidirectional && conn.toId === fromLocId) {
          neighbors.add(conn.fromId);
        }
      }

      for (const toLocId of neighbors) {
        // 如果目标地点已经拥有此流言，跳过
        if (locMap.has(toLocId)) continue;

        // 目标地点 locationRuntime 是否已经记录
        const targetRt = state.locationRuntime.get(toLocId);
        if (targetRt?.activeRumors?.includes(factId)) continue;

        // 目标地点是否有 NPC 已经知道该流言
        const npcsAtTarget = [...state.characters.values()].filter(
          (c) => c.kind === "npc" && c.alive && c.locationId === toLocId,
        );
        const allKnow =
          npcsAtTarget.length > 0 &&
          npcsAtTarget.every((npc) => npc.knowledge?.some((k) => k.factId === factId));
        if (allKnow) continue;

        const dedupeKey = `${factId}:${toLocId}`;
        if (proposedKeys.has(dedupeKey)) continue;
        proposedKeys.add(dedupeKey);

        const fromLoc = state.world.locations.find((l) => l.id === fromLocId);
        const toLoc = state.world.locations.find((l) => l.id === toLocId);

        events.push({
          type: "RUMOR_SPREAD",
          actorId: fromLocId,
          targetIds: [toLocId],
          payload: {
            factId,
            fromLocationId: fromLocId,
            toLocationId: toLocId,
            sourceEventId: info.sourceEventId,
            topic: "rumor",
            claim: `关于「${factId}」的传闻沿商道流传至 ${toLoc?.name ?? toLocId}`,
          },
          reason: `流言从 ${fromLoc?.name ?? fromLocId} 沿商道涟漪扩散至 ${toLoc?.name ?? toLocId}`,
          importance: "B",
        });
      }
    }
  }

  return events;
}
