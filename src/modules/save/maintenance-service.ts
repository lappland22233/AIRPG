/**
 * 本地数据维护服务（P2-15 分层收口）：
 * 视图此前直接开 readwrite 事务清库、直接调用 `estimateStorage`——
 * 事务与仓库名单属存储层细节，统一收在这里，视图只调用服务函数。
 */

import {
  estimateStorage,
  queryPersistedStorage,
  requestPersistedStorage,
  runInTransaction,
} from "@/db/indexed-db";
import { STORE_NAMES } from "@/db/schema";
import { clearAllMemoryKeys, clearLegacyLocalKeys } from "@/modules/ai/secure-config";
import { setActiveGlobalConfigId } from "@/modules/ai/ai-config-resolver";
import { REQUEST_LOG_STORAGE_LIMIT_BYTES, requestLogSizeBytes } from "@/modules/ai/request-log-storage";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { pruneSnapshots } from "./snapshot-manager";
import { notifyLocalStorageUpdated } from "./storage-events";

export interface ResetResult {
  /** 清空的仓库数（`schemaVersions` 保留，避免每次开库重放迁移记录） */
  clearedStores: number;
  /** 顺带清理的历史遗留明文密钥条数（P1-7/P2-1） */
  purgedLegacyKeys: number;
}

/** 清空全部本地数据（存档 / 配置 / 插件数据 / 遗留明文密钥） */
export async function resetAllLocalData(): Promise<ResetResult> {
  let clearedStores = 0;
  await runInTransaction([...STORE_NAMES], "readwrite", (tx) => {
    for (const name of STORE_NAMES) {
      if (name === "schemaVersions") continue;
      tx.objectStore(name).clear();
      clearedStores += 1;
    }
  });
  clearAllMemoryKeys();
  const purgedLegacyKeys = clearLegacyLocalKeys();
  setActiveGlobalConfigId(null);
  return { clearedStores, purgedLegacyKeys };
}

/** 原始存储用量（调试页展示用；不支持时返回 null） */
export function estimateStorageUsage(): Promise<{ usage: number; quota: number } | null> {
  return estimateStorage();
}

/** 存储用量展示文本（服务层集中处理「浏览器不支持」的情况） */
export async function describeStorageUsage(): Promise<string> {
  const est = await estimateStorage();
  if (!est) return "当前浏览器不支持存储估算";
  const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `已用 ${mb(est.usage)} / 配额 ${est.quota > 0 ? mb(est.quota) : "未知"}`;
}

/* ------------------------------------------------------------------ * P1-4 存储持久化 * ------------------------------------------------------------------ */

export interface PersistenceReport {
  /** 是否已获得「持久化存储」授权（浏览器不会在空间不足时静默清除本地库） */
  persisted: boolean;
  /** 环境不支持 navigator.storage.persist/persisted（旧浏览器 / Node 测试环境） */
  unsupported: boolean;
  /** 本次调用是否真的向浏览器发起了授权请求（已持久化或不支持时为 false） */
  requested: boolean;
}

/**
 * 请求浏览器把本站存储标记为「持久化」，避免配额紧张时被整库回收。
 * 已持久化或不支持时立即返回，不重复弹窗；失败不抛错（返回 persisted:false）。
 */
export async function ensurePersistence(): Promise<PersistenceReport> {
  const before = await queryPersistedStorage();
  if (before.unsupported) {
    return { persisted: before.persisted, unsupported: true, requested: false };
  }
  if (before.persisted) {
    return { persisted: true, unsupported: false, requested: false };
  }
  const after = await requestPersistedStorage();
  return { persisted: after.persisted, unsupported: after.unsupported, requested: true };
}

/** 持久化状态展示文本（视图只渲染一行，不解释 API 细节） */
export async function describePersistence(): Promise<string> {
  const report = await ensurePersistence();
  if (report.unsupported) return "存储持久化：当前环境不支持（数据仍会正常保存在本地）";
  if (report.persisted) return "存储持久化：已启用（系统不会在空间紧张时自动清除本地存档）";
  return "存储持久化：未获浏览器授权（空间不足时本地数据可能被回收，请定期导出存档备份）";
}

/* ------------------------------------------------------------------ * P1-4 空间余量 * ------------------------------------------------------------------ */

export interface HeadroomReport {
  /** 处理后是否已腾出 requiredBytes 的空间 */
  ok: boolean;
  requiredBytes: number;
  /** 当前可用字节；环境不支持估算时为 null */
  availableBytes: number | null;
  /** 本次裁剪掉的快照条数 */
  prunedSnapshots: number;
  /** 本次裁剪掉的请求日志字节数 */
  deletedLogBytes: number;
  /** 环境不支持存储估算，无法判定余量（未做任何裁剪） */
  unsupported: boolean;
}

async function availableBytes(): Promise<number | null> {
  const est = await estimateStorage();
  if (!est) return null;
  if (est.quota > 0) return Math.max(0, est.quota - est.usage);
  // 配额未知（部分浏览器返回 0）：只能报告用量，无法判定是否够用
  return null;
}

/**
 * 为一次预计写入 requiredBytes 的操作腾出空间：
 * 先按常规策略裁剪历史快照，仍不足则激进裁剪（每条时间线只留最近 1 个）并压缩请求日志。
 * 环境不支持估算时不做任何裁剪，返回 unsupported:true。
 */
export async function ensureHeadroom(requiredBytes: number): Promise<HeadroomReport> {
  const report: HeadroomReport = {
    ok: false,
    requiredBytes,
    availableBytes: null,
    prunedSnapshots: 0,
    deletedLogBytes: 0,
    unsupported: false,
  };

  const initial = await availableBytes();
  if (initial === null) {
    report.unsupported = true;
    report.availableBytes = null;
    return report;
  }
  report.availableBytes = initial;
  if (initial >= requiredBytes) {
    report.ok = true;
    return report;
  }

  const timelines = await timelinesRepository.getAll();

  // 第一轮：常规裁剪（保留最近 10 个 + 里程碑 + 手动快照）
  for (const timeline of timelines) {
    report.prunedSnapshots += await pruneSnapshots(timeline.id);
  }

  let freed = await availableBytes();
  if (freed !== null && freed < requiredBytes) {
    // 第二轮：激进裁剪（只保留每条时间线最近 1 个快照）+ 请求日志减半
    for (const timeline of timelines) {
      report.prunedSnapshots += await pruneSnapshots(timeline.id, { keepRecent: 1, milestoneEvery: 0 });
    }
    const logResult = await requestLogsRepository.pruneToByteLimit(
      Math.floor(REQUEST_LOG_STORAGE_LIMIT_BYTES / 2),
      requestLogSizeBytes,
    );
    report.deletedLogBytes = logResult.deletedBytes;
    freed = await availableBytes();
  }

  report.availableBytes = freed;
  report.ok = freed !== null && freed >= requiredBytes;
  if (report.prunedSnapshots > 0 || report.deletedLogBytes > 0) notifyLocalStorageUpdated();
  return report;
}
