/**
 * 本地数据维护服务（P2-15 分层收口）：
 * 视图此前直接开 readwrite 事务清库、直接调用 `estimateStorage`——
 * 事务与仓库名单属存储层细节，统一收在这里，视图只调用服务函数。
 */

import { estimateStorage, runInTransaction } from "@/db/indexed-db";
import { STORE_NAMES } from "@/db/schema";
import { clearLegacyLocalKeys } from "@/modules/ai/secure-config";
import { setActiveGlobalConfigId } from "@/modules/ai/ai-config-resolver";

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
