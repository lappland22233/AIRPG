import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentBudget } from "@/modules/ai/agent-runtime";
import { handleRuntimeFailures } from "@/modules/memory/error-correction-service";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { agentConfig } from "@/tests/helpers/agent-test-utils";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";

describe("失败反思的模型与共享预算", () => {
  beforeEach(async () => { await resetDatabase(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("预算不足以覆盖实际输出上限时不发请求，并保留本地纠错", async () => {
    // 时间线必须真实存在：纠错不再伪造 timeline meta（C16）
    await timelinesRepository.put({ id: "w1:main", worldId: "w1", createdAt: Date.now() });
    const config = agentConfig({ taskModels: { memory: "memory-model" }, taskMaxOutputTokens: { memory: 9000 } });
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    await handleRuntimeFailures({ worldId: "w1", timelineId: "w1:main", mode: "reflection", config,
      budget: new AgentBudget({ maxTotalTokens: 3000 }), issues: [{ scope: "game", channel: "narration", summary: "格式错误" }] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await timelinesRepository.get("w1:main"))?.contextCorrections?.[0].summary).toContain("格式错误");
  });

  it("时间线不存在时直接返回，不伪造 timeline meta", async () => {
    const config = agentConfig({ taskModels: { memory: "memory-model" } });
    await handleRuntimeFailures({ worldId: "w1", timelineId: "ghost-timeline", mode: "context", config: null,
      issues: [{ scope: "game", channel: "narration", summary: "格式错误" }] });
    expect(await timelinesRepository.get("ghost-timeline")).toBeUndefined();
  });

  it("反思请求和日志采用记忆模型，并按输出上限保守记账", async () => {
    const config = agentConfig({ taskModels: { memory: "memory-model" }, taskMaxOutputTokens: { memory: 9000 } });
    const budget = new AgentBudget({ maxTotalTokens: 50000 });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ instruction: "" }) } }],
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await handleRuntimeFailures({ worldId: "w1", timelineId: "w1:main", mode: "reflection", config, budget,
      issues: [{ scope: "game", channel: "narration", summary: "格式错误" }] });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ model: "memory-model", max_tokens: 9000 });
    expect(budget.tokens).toBeGreaterThanOrEqual(9000);
    expect((await requestLogsRepository.recent("w1", 10))[0]).toMatchObject({ modelName: "memory-model", channel: "memory", status: "success" });
  });
});
