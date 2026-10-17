/**
 * 请求日志仓库。
 */

import type { RequestLog } from "@/types";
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
}

export const requestLogsRepository = new RequestLogsRepository();
