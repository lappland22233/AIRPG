import { collectSaveFile } from "@/modules/save/save-service";
import { computeSaveChecksum } from "@/modules/save/save-validator";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { memoriesRepository } from "@/db/repositories/memories-repository";
import { summariesRepository } from "@/db/repositories/summaries-repository";
import type { SaveFile } from "@/types/save";

/** 导出一个可继续玩的普通存档，不改变正在进行的游戏。 */
export async function exportNormalSave(worldId: string, timelineId: string): Promise<SaveFile> {
  const save = await collectSaveFile(worldId, timelineId);
  if (save.world.godMode) save.world.godMode = { ...save.world.godMode, enabled: false };
  save.checksum = await computeSaveChecksum(save);
  return save;
}

/** 面向其他文字冒险工具的世界、当前状态、历史线索和近期剧情；不包含密钥或插件数据。 */
export async function exportStoryPrompt(worldId: string, timelineId: string): Promise<string> {
  const timeline = await timelinesRepository.get(timelineId);
  if (!timeline || timeline.worldId !== worldId) throw new Error("时间线不存在或不属于当前世界");
  const runtime = await GameRuntime.load(worldId, timelineId);
  if (!runtime) throw new Error("时间线尚无可导出的游戏进度");
  const state = runtime.getState();
  const world = { ...state.world, godMode: state.world.godMode ? { ...state.world.godMode, enabled: false } : undefined };
  // Prompt export does not include plugin data and must not depend on whether
  // a plugin's stored values are eligible for a portable save.
  const [entries, memories, summaries] = await Promise.all([
    narrativeHistoryRepository.byTimeline(timelineId),
    memoriesRepository.byTimeline(timelineId),
    summariesRepository.byTimeline(timelineId),
  ]);
  const recent = entries
    .filter((entry) => entry.worldId === worldId && entry.timelineId === timelineId)
    .sort((a, b) => a.seq - b.seq || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .slice(-20);
  const activeMemories = memories
    .filter((memory) => memory.worldId === worldId && memory.timelineId === timelineId && memory.status !== "superseded"
      && (memory.validUntil === undefined || memory.validUntil > state.worldTime))
    .sort((a, b) => a.validFrom - b.validFrom || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map(({ embedding: _embedding, embeddingModelName: _embeddingModelName, ...memory }) => memory);
  const pastSummaries = summaries
    .filter((summary) => summary.worldId === worldId && summary.timelineId === timelineId && summary.toSeq <= state.lastEventSeq)
    .sort((a, b) => a.fromSeq - b.fromSeq || a.toSeq - b.toSeq || a.id.localeCompare(b.id));
  return [
    "请根据以下世界设定和当前游戏状态，继续一段文字冒险。保留已有事实和角色关系，让玩家决定自己的行动。历史摘要和记忆仅作线索；区分事实、信念、传闻与有争议的记录，以当前状态为准。",
    "【世界设定】", JSON.stringify(world, null, 2),
    "【当前游戏状态】", JSON.stringify(runtime.serialize(), null, 2),
    "【长期记忆】", JSON.stringify(activeMemories, null, 2),
    "【历史摘要】", JSON.stringify(pastSummaries, null, 2),
    "【近期剧情】", JSON.stringify(recent, null, 2),
  ].join("\n\n");
}
