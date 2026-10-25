/**
 * 请求日志写入（成功与失败共用）。
 *
 * 从 `AiService` 的私有方法抽出：世界生成（`world-gen-service`）等其它 AI 调用路径
 * 也要遵守同一口径——**每次调用都留痕**，且写入失败绝不阻塞主流程。
 */

import type { RequestLog } from "@/types/ai";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";

export async function writeRequestLog(
  entry: Omit<RequestLog, "id" | "requestId" | "createdAt">,
): Promise<RequestLog> {
  const now = Date.now();
  const suffix = Math.random().toString(36).slice(2, 8);
  const log: RequestLog = {
    ...entry,
    id: `req_${now}_${suffix}`,
    requestId: `req_${now}_${suffix}`,
    createdAt: now,
  };
  try {
    await requestLogsRepository.put(log);
  } catch {
    console.warn("[worldloom] 请求日志写入失败");
  }
  return log;
}
