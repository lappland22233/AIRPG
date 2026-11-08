/**
 * 请求日志仓库。
 */

import type { RequestLog } from "@/types";
import { runInTransaction } from "@/db/indexed-db";
import { BaseRepository } from "./base-repository";

export class RequestLogsRepository extends BaseRepository<RequestLog> {
  constructor() {
    super("requestLogs");
  }

  async recent(worldId: string, limit = 50): Promise<RequestLog[]> {
    // 使用复合索引 worldId_createdAt（schema 中无单独 worldId 索引）
    const logs = await this.byIndex("worldId_createdAt", IDBKeyRange.bound([worldId, -Infinity], [worldId, Infinity]));
    return logs.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
  }

  async byWorld(worldId: string): Promise<RequestLog[]> {
    return this.byIndex("worldId_createdAt", IDBKeyRange.bound([worldId, -Infinity], [worldId, Infinity]));
  }

  async byTimeline(timelineId: string): Promise<RequestLog[]> {
    return this.byIndex("timelineId", timelineId);
  }

  async pruneToByteLimit(
    maxBytes: number,
    sizeOf: (log: RequestLog) => number,
  ): Promise<{ deletedCount: number; deletedBytes: number }> {
    return runInTransaction(["requestLogs"], "readwrite", (tx) => new Promise((resolve, reject) => {
      const store = tx.objectStore("requestLogs");
      const request = store.getAll() as IDBRequest<RequestLog[]>;
      request.onsuccess = () => {
        const logs = request.result;
        let totalBytes = logs.reduce((total, log) => total + sizeOf(log), 0);
        let deletedCount = 0;
        let deletedBytes = 0;
        for (const log of [...logs].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
          if (totalBytes <= maxBytes) break;
          const bytes = sizeOf(log);
          store.delete(log.id);
          totalBytes -= bytes;
          deletedBytes += bytes;
          deletedCount += 1;
        }
        resolve({ deletedCount, deletedBytes });
      };
      request.onerror = () => reject(request.error);
    }));
  }
}

export const requestLogsRepository = new RequestLogsRepository();
