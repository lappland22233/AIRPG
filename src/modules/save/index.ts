/**
 * save 模块出口：格式迁移、校验、快照、时间线、完整性与存档服务。
 */

export {
  ENGINE_VERSION,
  SAVE_FORMAT_VERSION,
  registerSaveMigration,
  unregisterSaveMigration,
  listSaveMigrations,
  migrateSave,
} from "./save-format";
export type { SaveMigrationStep, MigrationOutcome } from "./save-format";
export { validateSaveFile, computeSaveChecksum } from "./save-validator";
export type { ValidateOutcome } from "./save-validator";
export {
  SNAPSHOT_INTERVAL_TURNS,
  SNAPSHOT_KEEP_RECENT,
  SNAPSHOT_MILESTONE_TURNS,
  classifySnapshotTrigger,
  createSnapshot,
  attachSnapshotPolicy,
  listSnapshots,
  pruneSnapshots,
  selectPrunedSnapshotIds,
} from "./snapshot-manager";
export type { SnapshotPolicyOptions, PruneSnapshotsOptions } from "./snapshot-manager";
export { deriveTurnCount, persistState, rollbackTimeline, createBranch } from "./timeline-manager";
export { checkTimelineIntegrity, planRepair, repairTimeline, evaluateRepairExecutability } from "./integrity-service";
export type { RepairPlan, RepairExecutability } from "./integrity-service";
export {
  resetAllLocalData,
  estimateStorageUsage,
  describeStorageUsage,
  ensurePersistence,
  describePersistence,
  ensureHeadroom,
} from "./maintenance-service";
export type { ResetResult, PersistenceReport, HeadroomReport } from "./maintenance-service";
export {
  LOCAL_STORAGE_UPDATED_EVENT,
  STORAGE_WARNING_EVENT,
  notifyLocalStorageUpdated,
  notifyStorageWarning,
} from "./storage-events";
export type { StorageWarningDetail } from "./storage-events";
export { collectSaveFile, exportSaveJson, importSaveFile, saveService } from "./save-service";
