import { describe, expect, it, beforeEach } from "vitest";
import type { RequestLog } from "@/types/ai";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import { fitRequestLogWithinBytes, requestLogSizeBytes } from "@/modules/ai/request-log-storage";
import { clampPageIndex, compressRequestLogs } from "@/modules/ai/request-log-management";

function log(id: string, createdAt: number, prompt = ""): RequestLog {
  return {
    id, requestId: id, worldId: "world-test", timelineId: "main", providerId: "test", modelName: "model-test",
    promptVersion: "test-v1", usage: {}, durationMs: 10, status: "success", retryCount: 0, createdAt,
    diagnostics: { prompt: [{ role: "user", content: prompt }], responseText: "{}", localParse: "parsed" },
  };
}

describe("AI 调用记录按字节管理", () => {
  beforeEach(resetDatabase);

  it("刷新或删除后把页码夹回仍有记录的最后一页", () => {
    // 51 条记录时第 2 页只有一条；删掉后 50 条只剩 1 页。
    expect(clampPageIndex(1, 1)).toBe(0);
    expect(clampPageIndex(1, 2)).toBe(1);
    expect(clampPageIndex(0, 0)).toBe(0);
  });

  it("正常大小记录保留完整提示词和响应，不按字符数预先截断", () => {
    const original = log("normal", 1, "世界设定".repeat(10_000));
    const fitted = fitRequestLogWithinBytes(original, requestLogSizeBytes(original) + 20);
    expect(fitted.diagnostics?.prompt[0].content).toBe(original.diagnostics?.prompt[0].content);
    expect(fitted.diagnostics?.truncated).toBeUndefined();
  });

  it("只有单条记录超出空间预算时才截断诊断文本，并遵守字节预算", () => {
    const original = log("large", 1, "世界".repeat(10_000));
    const fitted = fitRequestLogWithinBytes(original, 1_500);
    expect(fitted.diagnostics?.truncated).toBe(true);
    expect(requestLogSizeBytes(fitted)).toBeLessThanOrEqual(1_500);
    expect(fitted.diagnostics?.prompt[0].content.length).toBeLessThan(original.diagnostics?.prompt[0].content.length ?? 0);
  });

  it("总量超过预算时按时间先删除最早的记录", async () => {
    const logs = [log("old", 1, "旧"), log("middle", 2, "中"), log("new", 3, "新")];
    for (const row of logs) await requestLogsRepository.put(row);
    const budget = requestLogSizeBytes(logs[1]) + requestLogSizeBytes(logs[2]);

    const pruned = await requestLogsRepository.pruneToByteLimit(budget, requestLogSizeBytes);

    expect(pruned.deletedCount).toBe(1);
    expect((await requestLogsRepository.getAll()).map((row) => row.id).sort()).toEqual(["middle", "new"]);
  });

  it("压缩导出生成可解压的 gzip JSON", async () => {
    const blob = await compressRequestLogs([log("export", 1, "保留完整提示词")]);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.slice(0, 2)]).toEqual([0x1f, 0x8b]);
    const decompressed = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
    expect(decompressed).toContain("保留完整提示词");
    expect(decompressed).toContain("worldloom-ai-call-logs");
  });
});
