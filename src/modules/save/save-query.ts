/**
 * 存档查询服务（P2-15 分层收口）：把「视图直接查仓库」的读操作集中到服务层。
 * 视图只消费返回值，不再 import `@/db/repositories/**`。
 */

import type { GameStateHead, Snapshot, TimelineMeta } from "@/types/save";
import type { RequestLog } from "@/types/ai";
import type { TimelineId, WorldId, GameEvent } from "@/types";
import { gameStatesRepository } from "@/db/repositories/game-states-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { timelinesRepository, mainTimelineId } from "@/db/repositories/timelines-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";

/** 时间线快览信息 */
export interface TimelineSummary {
  locationName?: string;
  playerLevel?: number;
  playerHp?: number;
  playerMaxHp?: number;
  activeQuestsCount?: number;
}

/** 时间线列表行（存档页时间线列表用） */
export interface TimelineRow {
  meta: TimelineMeta;
  turnCount: number;
  eventCount: number;
  isMain: boolean;
  summary?: TimelineSummary;
}

export async function listTimelineRows(worldId: WorldId): Promise<TimelineRow[]> {
  const [metas, world] = await Promise.all([
    timelinesRepository.byWorld(worldId),
    worldsRepository.get(worldId),
  ]);
  // 阶段五长局优化：并发加载时间线状态头与计数，消除串行排队
  const rows: TimelineRow[] = await Promise.all(
    metas.map(async (meta) => {
      const [head, eventCount] = await Promise.all([
        gameStatesRepository.getHead(meta.worldId, meta.id),
        eventsRepository.countByTimeline(meta.id),
      ]);

      let summary: TimelineSummary | undefined;
      if (head?.lastSnapshotId) {
        try {
          const snapshot = await snapshotsRepository.get(head.lastSnapshotId);
          if (snapshot?.state) {
            const player = snapshot.state.characters.find((c) => c.kind === "player");
            const location =
              world?.locations.find((l) => l.id === player?.locationId) ??
              snapshot.state.addedLocations?.find((l) => l.id === player?.locationId);
            summary = {
              locationName: location?.name ?? (player?.locationId ? "未知地点" : undefined),
              playerLevel: player?.level,
              playerHp: player?.hp,
              playerMaxHp: player?.maxHp,
              activeQuestsCount: snapshot.state.quests?.filter((q) => q.status === "active").length ?? 0,
            };
          }
        } catch {
          // 降级：快照未查到不阻断时间线展示
        }
      }

      return {
        meta,
        turnCount: head?.turnCount ?? 0,
        eventCount,
        isMain: meta.id === mainTimelineId(meta.worldId),
        summary,
      };
    }),
  );
  rows.sort((a, b) => Number(b.isMain) - Number(a.isMain) || a.meta.createdAt - b.meta.createdAt);
  return rows;
}

/** 状态头 */
export function loadHead(worldId: WorldId, timelineId: TimelineId): Promise<GameStateHead | undefined> {
  return gameStatesRepository.getHead(worldId, timelineId);
}

/** 时间线全部事件（叙事日志页 / 调试页用） */
export function loadTimelineEvents(timelineId: TimelineId): Promise<GameEvent[]> {
  return eventsRepository.byTimeline(timelineId);
}

/** 时间线快照（调试页用） */
export function loadSnapshots(timelineId: TimelineId): Promise<Snapshot[]> {
  return snapshotsRepository.byTimeline(timelineId);
}

/** 最近的 AI 请求日志（调试页用） */
export function recentRequestLogs(worldId: WorldId): Promise<RequestLog[]> {
  return requestLogsRepository.recent(worldId);
}

export { mainTimelineId };
