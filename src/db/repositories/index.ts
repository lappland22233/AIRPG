/**
 * Repository 总出口。后续阶段按需新增：relationships / memories / summaries /
 * snapshots / narrativeHistory / pluginData。
 */

export { BaseRepository } from "./base-repository";
export { worldsRepository, WorldsRepository } from "./worlds-repository";
export { saveSlotsRepository, SaveSlotsRepository } from "./save-slots-repository";
export { schemaVersionsRepository, SchemaVersionsRepository } from "./schema-versions-repository";
export { pluginInstancesRepository, PluginInstancesRepository } from "./plugin-instances-repository";
export { eventsRepository, EventsRepository } from "./events-repository";
export { charactersRepository, CharactersRepository } from "./characters-repository";
export { questsRepository, QuestsRepository } from "./quests-repository";
export { itemsRepository, ItemsRepository } from "./items-repository";
export { gameStatesRepository, GameStatesRepository } from "./game-states-repository";
export { timelinesRepository, TimelinesRepository, mainTimelineId } from "./timelines-repository";
export { locationsRepository, LocationsRepository } from "./locations-repository";
export { aiConfigsRepository, AiConfigsRepository } from "./ai-configs-repository";
export { requestLogsRepository, RequestLogsRepository } from "./request-logs-repository";
export { memoriesRepository, MemoriesRepository } from "./memories-repository";
export { summariesRepository, SummariesRepository } from "./summaries-repository";
export { snapshotsRepository, SnapshotsRepository } from "./snapshots-repository";
export { narrativeHistoryRepository, NarrativeHistoryRepository } from "./narrative-history-repository";
export { aiProposalsRepository, AiProposalsRepository } from "./ai-proposals-repository";
