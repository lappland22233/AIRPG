/**
 * 级联删除服务：彻底清除世界及其所有从属的时间线、事件日志、历史快照、记忆、叙事条目、请求日志
 * 以及实体、存档槽、配置和插件数据（阶段六完善：覆盖全部 19 个 store 中带 world/timeline 归属的数据）。
 */

import { worldsRepository } from "@/db/repositories/worlds-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { gameStatesRepository, GameStatesRepository } from "@/db/repositories/game-states-repository";
import { saveSlotsRepository } from "@/db/repositories/save-slots-repository";
import { charactersRepository } from "@/db/repositories/characters-repository";
import { locationsRepository } from "@/db/repositories/locations-repository";
import { itemsRepository } from "@/db/repositories/items-repository";
import { questsRepository } from "@/db/repositories/quests-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { pluginDataRepository } from "@/db/repositories/plugin-data-repository";

export interface CascadeDeleteReport {
  worldId: string;
  timelinesDeleted: number;
  eventsDeleted: number;
  snapshotsDeleted: number;
  memoriesDeleted: number;
  narrativesDeleted: number;
  proposalsDeleted: number;
  requestLogsDeleted: number;
  gameStatesDeleted: number;
  saveSlotsDeleted: number;
  charactersDeleted: number;
  locationsDeleted: number;
  itemsDeleted: number;
  questsDeleted: number;
  summariesDeleted: number;
  aiConfigsDeleted: number;
  pluginDataDeleted: number;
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
    gameStatesDeleted: 0,
    saveSlotsDeleted: 0,
    charactersDeleted: 0,
    locationsDeleted: 0,
    itemsDeleted: 0,
    questsDeleted: 0,
    summariesDeleted: 0,
    aiConfigsDeleted: 0,
    pluginDataDeleted: 0,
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

    // 清理摘要
    const summaries = await summariesRepository.byTimeline(tid);
    if (summaries.length > 0) {
      await summariesRepository.deleteMany(summaries.map((s) => s.id));
      report.summariesDeleted += summaries.length;
    }

    // 清理状态头
    const headId = GameStatesRepository.headId(worldId, tid);
    const head = await gameStatesRepository.get(headId);
    if (head) {
      await gameStatesRepository.delete(headId);
      report.gameStatesDeleted += 1;
    }
  }

  // 3. 清理属于世界的实体与数据
  // 角色
  const chars = await charactersRepository.byIndex("worldId", worldId);
  if (chars.length > 0) {
    await charactersRepository.deleteMany(chars.map((c) => c.id));
    report.charactersDeleted += chars.length;
  }

  // 地点
  const locs = await locationsRepository.byIndex("worldId", worldId);
  if (locs.length > 0) {
    await locationsRepository.deleteMany(locs.map((l) => l.id));
    report.locationsDeleted += locs.length;
  }

  // 物品
  const items = await itemsRepository.byIndex("worldId", worldId);
  if (items.length > 0) {
    await itemsRepository.deleteMany(items.map((i) => i.id));
    report.itemsDeleted += items.length;
  }

  // 任务
  const quests = await questsRepository.byIndex("worldId", worldId);
  if (quests.length > 0) {
    await questsRepository.deleteMany(quests.map((q) => q.id));
    report.questsDeleted += quests.length;
  }

  // 存档槽
  const slots = await saveSlotsRepository.listForWorld(worldId);
  if (slots.length > 0) {
    await saveSlotsRepository.deleteMany(slots.map((s) => s.id));
    report.saveSlotsDeleted += slots.length;
  }

  // AI 配置（世界级专属）
  const aiConfigs = await aiConfigsRepository.listForWorld(worldId);
  if (aiConfigs.length > 0) {
    await aiConfigsRepository.deleteMany(aiConfigs.map((c) => c.id));
    report.aiConfigsDeleted += aiConfigs.length;
  }

  // 插件数据（世界级专属）
  const pluginData = await pluginDataRepository.byWorld(worldId);
  if (pluginData.length > 0) {
    await pluginDataRepository.deleteMany(pluginData.map((p) => p.id));
    report.pluginDataDeleted += pluginData.length;
  }

  // 请求日志（全量删除，不截断）
  const logs = await requestLogsRepository.recent(worldId, Number.MAX_SAFE_INTEGER);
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

export interface TimelineCascadeDeleteReport {
  timelineId: string;
  eventsDeleted: number;
  snapshotsDeleted: number;
  memoriesDeleted: number;
  narrativesDeleted: number;
  proposalsDeleted: number;
  charactersDeleted: number;
  locationsDeleted: number;
  itemsDeleted: number;
  questsDeleted: number;
  summariesDeleted: number;
  gameStatesDeleted: number;
  saveSlotsDeleted: number;
  timelineDeleted: boolean;
}

/** 单时间线级联清理：删除指定时间线下的所有从属数据 */
export async function purgeTimelineCascade(worldId: string, timelineId: string): Promise<TimelineCascadeDeleteReport> {
  if (timelineId === `${worldId}:main` || timelineId === "main") {
    throw new Error("主时间线禁止级联删除");
  }
  const report: TimelineCascadeDeleteReport = {
    timelineId,
    eventsDeleted: 0,
    snapshotsDeleted: 0,
    memoriesDeleted: 0,
    narrativesDeleted: 0,
    proposalsDeleted: 0,
    charactersDeleted: 0,
    locationsDeleted: 0,
    itemsDeleted: 0,
    questsDeleted: 0,
    summariesDeleted: 0,
    gameStatesDeleted: 0,
    saveSlotsDeleted: 0,
    timelineDeleted: false,
  };

  const events = await eventsRepository.byTimeline(timelineId);
  if (events.length > 0) {
    await eventsRepository.deleteMany(events.map((e) => e.id));
    report.eventsDeleted = events.length;
  }

  const snapshots = await snapshotsRepository.byTimeline(timelineId);
  if (snapshots.length > 0) {
    await snapshotsRepository.deleteMany(snapshots.map((s) => s.id));
    report.snapshotsDeleted = snapshots.length;
  }

  const memories = await memoriesRepository.byTimeline(timelineId);
  if (memories.length > 0) {
    await memoriesRepository.deleteMany(memories.map((m) => m.id));
    report.memoriesDeleted = memories.length;
  }

  const narratives = await narrativeHistoryRepository.byTimeline(timelineId);
  if (narratives.length > 0) {
    await narrativeHistoryRepository.deleteMany(narratives.map((n) => n.id));
    report.narrativesDeleted = narratives.length;
  }

  const proposals = await aiProposalsRepository.byTimeline(timelineId);
  if (proposals.length > 0) {
    await aiProposalsRepository.deleteMany(proposals.map((p) => p.id));
    report.proposalsDeleted = proposals.length;
  }

  const summaries = await summariesRepository.byTimeline(timelineId);
  if (summaries.length > 0) {
    await summariesRepository.deleteMany(summaries.map((s) => s.id));
    report.summariesDeleted = summaries.length;
  }

  const chars = await charactersRepository.byTimeline(worldId, timelineId);
  if (chars.length > 0) {
    await charactersRepository.deleteMany(chars.map((c) => c.id));
    report.charactersDeleted = chars.length;
  }

  const locs = await locationsRepository.byTimeline(worldId, timelineId);
  if (locs.length > 0) {
    await locationsRepository.deleteMany(locs.map((l) => l.id));
    report.locationsDeleted = locs.length;
  }

  const items = await itemsRepository.byTimeline(worldId, timelineId);
  if (items.length > 0) {
    await itemsRepository.deleteMany(items.map((i) => i.id));
    report.itemsDeleted = items.length;
  }

  const quests = await questsRepository.byTimeline(worldId, timelineId);
  if (quests.length > 0) {
    await questsRepository.deleteMany(quests.map((q) => q.id));
    report.questsDeleted = quests.length;
  }

  const headId = GameStatesRepository.headId(worldId, timelineId);
  const head = await gameStatesRepository.get(headId);
  if (head) {
    await gameStatesRepository.delete(headId);
    report.gameStatesDeleted = 1;
  }

  const slots = await saveSlotsRepository.listForTimeline(timelineId);
  if (slots.length > 0) {
    await saveSlotsRepository.deleteMany(slots.map((s) => s.id));
    report.saveSlotsDeleted = slots.length;
  }

  const logs = await requestLogsRepository.byTimeline(timelineId);
  if (logs.length > 0) {
    await requestLogsRepository.deleteMany(logs.map((l) => l.id));
  }

  await timelinesRepository.delete(timelineId);
  report.timelineDeleted = true;

  return report;
}
