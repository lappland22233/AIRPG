/**
 * 级联删除服务：彻底清除世界及其所有从属的时间线、事件日志、历史快照、记忆、叙事条目与请求日志。
 */

import { worldsRepository } from "@/db/repositories/worlds-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";

export interface CascadeDeleteReport {
  worldId: string;
  timelinesDeleted: number;
  eventsDeleted: number;
  snapshotsDeleted: number;
  memoriesDeleted: number;
  narrativesDeleted: number;
  proposalsDeleted: number;
  requestLogsDeleted: number;
}

export async function purgeWorldCascade(worldId: string): Promise<CascadeDeleteReport> {
  const report: CascadeDeleteReport = {
    worldId,
    timelinesDeleted: 0,
    eventsDeleted: 0,
    snapshotsDeleted: 0,
    memoriesDeleted: 0,
    narrativesDeleted: 0,
    proposalsDeleted: 0,
    requestLogsDeleted: 0,
  };

  // 1. 获取该世界的所有时间线
  const timelines = await timelinesRepository.byWorld(worldId);

  // 2. 清理各时间线下的从属数据
  for (const timeline of timelines) {
    const tid = timeline.id;

    // 清理事件
    const events = await eventsRepository.byTimeline(tid);
    if (events.length > 0) {
      await eventsRepository.deleteMany(events.map((e) => e.id));
      report.eventsDeleted += events.length;
    }

    // 清理快照
    const snapshots = await snapshotsRepository.byTimeline(tid);
    if (snapshots.length > 0) {
      await snapshotsRepository.deleteMany(snapshots.map((s) => s.id));
      report.snapshotsDeleted += snapshots.length;
    }

    // 清理记忆
    const memories = await memoriesRepository.byTimeline(tid);
    if (memories.length > 0) {
      await memoriesRepository.deleteMany(memories.map((m) => m.id));
      report.memoriesDeleted += memories.length;
    }

    // 清理叙事历史
    const narratives = await narrativeHistoryRepository.byTimeline(tid);
    if (narratives.length > 0) {
      await narrativeHistoryRepository.deleteMany(narratives.map((n) => n.id));
      report.narrativesDeleted += narratives.length;
    }

    // 清理 AI 提议
    const proposals = await aiProposalsRepository.byTimeline(tid);
    if (proposals.length > 0) {
      await aiProposalsRepository.deleteMany(proposals.map((p) => p.id));
      report.proposalsDeleted += proposals.length;
    }
  }

  // 3. 清理请求日志
  const logs = await requestLogsRepository.recent(worldId, 10000);
  if (logs.length > 0) {
    await requestLogsRepository.deleteMany(logs.map((l) => l.id));
    report.requestLogsDeleted += logs.length;
  }

  // 4. 清理时间线实体
  if (timelines.length > 0) {
    await timelinesRepository.deleteMany(timelines.map((t) => t.id));
    report.timelinesDeleted += timelines.length;
  }

  // 5. 清理世界定义本身
  await worldsRepository.delete(worldId);

  return report;
}

