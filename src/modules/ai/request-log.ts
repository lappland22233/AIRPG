/**
 * 请求日志写入（成功与失败共用）。
 *
 * 从 `AiService` 的私有方法抽出：世界生成（`world-gen-service`）等其它 AI 调用路径
 * 也要遵守同一口径——**每次调用都留痕**，且写入失败绝不阻塞主流程。
 */

import type { RequestLog } from "@/types/ai";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { REQUEST_LOG_STORAGE_LIMIT_BYTES, fitRequestLogWithinBytes, requestLogSizeBytes } from "./request-log-storage";
import { notifyLocalStorageUpdated } from "@/modules/save/storage-events";

export async function writeRequestLog(
  entry: Omit<RequestLog, "id" | "requestId" | "createdAt">,
): Promise<RequestLog> {
  const now = Date.now();
  // C15：用 crypto.randomUUID 取代 `Date.now()+Math.random(6位)`——同一毫秒内的并发写入
  // （多通道/多 Agent）会碰撞出相同 id，导致 IndexedDB 主键冲突与日志互相覆盖。
  const uuid = crypto.randomUUID();
  const log: RequestLog = {
    ...entry,
    diagnostics: entry.diagnostics,
    id: `req_${uuid}`,
    requestId: `req_${uuid}`,
    createdAt: now,
  };
  try {
    const fitted = fitRequestLogWithinBytes(log);
    await requestLogsRepository.put(fitted);
    await enforceRequestLogStorageLimit();
    return fitted;
  } catch {
    console.warn("[worldloom] 请求日志写入失败");
  }
  return log;
}

/** Reapply the total byte budget after a stored diagnostic is updated in place. */
export async function enforceRequestLogStorageLimit(): Promise<void> {
  await requestLogsRepository.pruneToByteLimit(REQUEST_LOG_STORAGE_LIMIT_BYTES, requestLogSizeBytes);
  notifyLocalStorageUpdated();
}
