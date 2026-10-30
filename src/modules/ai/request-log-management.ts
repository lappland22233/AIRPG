import type { RequestLog } from "@/types/ai";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { notifyLocalStorageUpdated } from "@/modules/save/storage-events";
import { enforceRequestLogStorageLimit } from "./request-log";
import { REQUEST_LOG_STORAGE_LIMIT_BYTES, requestLogSizeBytes } from "./request-log-storage";

export interface RequestLogStorageReport {
  logs: RequestLog[];
  sizeBytes: number;
  limitBytes: number;
}

/** Zero-based pagination guard after filters, deletion, or refresh shrink the result set. */
export function clampPageIndex(page: number, pageCount: number): number {
  return Math.max(0, Math.min(Math.floor(page), Math.max(0, Math.ceil(pageCount) - 1)));
}

export async function loadRequestLogStorageReport(): Promise<RequestLogStorageReport> {
  await enforceRequestLogStorageLimit();
  const logs = (await requestLogsRepository.getAll()).sort((a, b) => b.createdAt - a.createdAt);
  return {
    logs,
    sizeBytes: logs.reduce((total, log) => total + requestLogSizeBytes(log), 0),
    limitBytes: REQUEST_LOG_STORAGE_LIMIT_BYTES,
  };
}

export async function getAllRequestLogs(): Promise<RequestLog[]> {
  return requestLogsRepository.getAll();
}

export async function deleteRequestLogs(ids: string[]): Promise<void> {
  await requestLogsRepository.deleteMany(ids);
  if (ids.length) notifyLocalStorageUpdated();
}

export async function compressRequestLogs(logs: RequestLog[]): Promise<Blob> {
  if (typeof CompressionStream === "undefined") {
    throw new Error("此浏览器不支持 gzip 压缩导出，请使用新版浏览器。");
  }
  const json = new Blob([JSON.stringify({
    format: "worldloom-ai-call-logs",
    version: 1,
    exportedAt: new Date().toISOString(),
    count: logs.length,
    logs,
  })], { type: "application/json" });
  const compressed = json.stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(compressed).blob();
}

export function formatStorageBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
