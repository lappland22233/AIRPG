/**
 * 数据库迁移登记（阶段 6 完善）。
 * 每条迁移：从 fromVersion 到 toVersion 的纯数据变换函数。
 */

import type { StoreName } from "./schema";

export interface Migration {
  fromVersion: number;
  toVersion: number;
  name: string;
  /** 在 versionchange 事务内对指定仓库执行数据变换 */
  run(tx: IDBTransaction, stores: Record<StoreName, IDBObjectStore | undefined>): void;
}

export const MIGRATIONS: Migration[] = [
  {
    fromVersion: 2,
    toVersion: 3,
    name: "builtin:2-3-ai-proposals",
    // 新增 aiProposals 仓库（AI 提议事件待确认项）。仓库由 upgradeDatabase 自动创建，
    // 此处无数据变换 —— 登记在此仅为保留迁移轨迹。
    run() {
      /* 无数据迁移 */
    },
  },
];

/** 已应用的 schema 版本记录（schemaVersions 仓库） */
export interface SchemaVersionRecord {
  id: string; // "global"
  version: number;
  appliedAt: number;
  migrations: string[];
}
