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
  classifySnapshotTrigger,
  createSnapshot,
  attachSnapshotPolicy,
  listSnapshots,
} from "./snapshot-manager";
export type { SnapshotPolicyOptions } from "./snapshot-manager";
export { deriveTurnCount, persistState, rollbackTimeline, createBranch } from "./timeline-manager";
export { checkTimelineIntegrity, planRepair, repairTimeline } from "./integrity-service";
export type { RepairPlan } from "./integrity-service";
export { collectSaveFile, exportSaveJson, importSaveFile, saveService } from "./save-service";
