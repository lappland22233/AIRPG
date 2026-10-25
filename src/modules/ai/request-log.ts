/**
 * 请求日志写入（成功与失败共用）。
 *
 * 从 `AiService` 的私有方法抽出：世界生成（`world-gen-service`）等其它 AI 调用路径
 * 也要遵守同一口径——**每次调用都留痕**，且写入失败绝不阻塞主流程。
 */

import type { RequestDiagnostics, RequestLog } from "@/types/ai";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";

export async function writeRequestLog(
  entry: Omit<RequestLog, "id" | "requestId" | "createdAt">,
): Promise<RequestLog> {
  const now = Date.now();
  const suffix = Math.random().toString(36).slice(2, 8);
  const log: RequestLog = {
    ...entry,
    diagnostics: entry.diagnostics ? boundDiagnostics(entry.diagnostics) : undefined,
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

/** Keep request snapshots useful while preventing one response from growing local logs without bound. */
function boundDiagnostics(diagnostics: RequestDiagnostics): RequestDiagnostics {
  const promptBudget = 16_000;
  const responseLimit = 18_000;
  const parseLimit = 6_000;
  let remaining = promptBudget;
  let truncated = diagnostics.truncated === true;
  const prompt = diagnostics.prompt.map((message) => {
    const content = message.content.slice(0, remaining);
    if (content.length < message.content.length) truncated = true;
    remaining = Math.max(0, remaining - content.length);
    return { role: message.role, content };
  });
  const responseText = diagnostics.responseText.slice(0, responseLimit);
  const localParse = diagnostics.localParse.slice(0, parseLimit);
  if (responseText.length < diagnostics.responseText.length || localParse.length < diagnostics.localParse.length) truncated = true;
  return { prompt, responseText, localParse, ...(truncated ? { truncated: true } : {}) };
}
