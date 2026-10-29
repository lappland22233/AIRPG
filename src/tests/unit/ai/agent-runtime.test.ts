import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { runAgent, AgentBudget, resetAgentCapabilitiesForTests } from "@/modules/ai/agent-runtime";
import { createAdapter } from "@/modules/ai/providers/adapter-registry";
import { agentConfig, response } from "@/tests/helpers/agent-test-utils";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import { AiServiceError } from "@/types/ai";

const definition = { type: "function" as const, function: { name: "lookup", description: "lookup", parameters: { type: "object", properties: {} } } };
const call = (id = "call-1") => ({ id, type: "function" as const, function: { name: "lookup", arguments: "{}" } });
function fixture() {
  const config = agentConfig();
  const execute = vi.fn(async () => ({ id: "actual-instance" }));
  return { adapter: createAdapter(config), config, task: "interaction" as const,
    scope: { worldId: "w", timelineId: "t", turnId: "turn" }, messages: [{ role: "system" as const, content: "stable" }, { role: "user" as const, content: "task" }],
    tools: { definitions: [definition], execute }, budget: new AgentBudget() };
}
beforeEach(async () => { await resetDatabase(); resetAgentCapabilitiesForTests(); });
afterEach(() => { vi.unstubAllGlobals(); });
describe("bounded agent runtime", () => {
  it("accepts a higher per-agent step budget and actually completes a longer tool loop", async () => {
    const input = fixture();
    input.budget = new AgentBudget({ maxRequests: 20, maxStepsPerAgent: 6, maxToolCalls: 40, maxTotalTokens: 100000 });
    const fetchMock = vi.fn();
    for (let i = 0; i < 5; i++) fetchMock.mockResolvedValueOnce(response(null, [call(`call-${i}`)]));
    fetchMock.mockResolvedValueOnce(response({ proposedEvents: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await runAgent({ ...input, promptVersion: "test" });
    expect(input.budget.requests).toBe(6);
    expect(input.budget.limits).toMatchObject({ maxRequests: 20, maxStepsPerAgent: 6, maxToolCalls: 40, maxTotalTokens: 100000 });
  });
  it("rejects invalid limits by falling back to the defaults", () => {
    const budget = new AgentBudget({ maxRequests: -1, maxStepsPerAgent: Infinity, maxDurationMs: 2147483648 });
    expect(budget.limits).toMatchObject({ maxRequests: 12, maxStepsPerAgent: 4, maxDurationMs: 120000 });
  });
  it("continues native tool-only responses, preserves call IDs and logs every physical request", async () => {
    const input = fixture();
    const fetchMock = vi.fn().mockResolvedValueOnce(response(null, [call()])).mockResolvedValueOnce(response({ proposedEvents: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await runAgent({ ...input, promptVersion: "test" });
    expect(JSON.parse(result.content)).toEqual({ proposedEvents: [] });
    expect(input.tools.execute).toHaveBeenCalledWith("lookup", {});
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "call-1", content: '{"id":"actual-instance"}' });
    expect(second.messages[0]).toEqual(JSON.parse(fetchMock.mock.calls[0][1].body).messages[0]);
    expect(result.logs).toHaveLength(2);
    expect(result.logs.map(l => l.agentStep)).toEqual([1, 2]);
    expect(result.logs[0].usage.promptTokens).toBe(100);
  });
  it("automatically falls back to JSON protocol only for unsupported tools", async () => {
    const input = fixture();
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('{"error":"tools not supported"}', { status: 400 }))
      .mockResolvedValueOnce(response({ toolCalls: [{ id: "json-1", name: "lookup", arguments: {} }] }))
      .mockResolvedValueOnce(response({ final: { proposedEvents: [] } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await runAgent({ ...input, promptVersion: "test" });
    expect(result.logs.map(l => l.agentProtocol)).toEqual(["native", "json", "json"]);
    expect(result.logs.map(l => l.status)).toEqual(["error", "success", "success"]);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).not.toHaveProperty("tools");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).messages.at(-1).content).toContain("actual-instance");
    expect(result.logs[1].toolCalls).toBe(1);
  });
  it("does not treat unrelated HTTP 400 or 401 as unsupported tools", async () => {
    const input = fixture();
    const fetchMock = vi.fn(async () => new Response("invalid model", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(runAgent({ ...input, promptVersion: "test" })).rejects.toMatchObject({ type: "http_400" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("shares duplicate reads without allowing a repeated-query loop to run indefinitely", async () => {
    const input = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => response(null, [call()])));
    await expect(runAgent({ ...input, promptVersion: "test" })).rejects.toMatchObject({ type: "agent_budget" });
    expect(input.tools.execute).toHaveBeenCalledTimes(1);
    expect(input.budget.requests).toBe(4);
  });
  it("counts and records network retries, sharing the turn limit", async () => {
    const input = fixture();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("fail", { status: 503 })).mockResolvedValueOnce(response({ done: true })));
    const result = await runAgent({ ...input, promptVersion: "test" });
    expect(result.logs.map(l => l.status)).toEqual(["error", "success"]);
    expect(input.budget.requests).toBe(2);
    expect(result.logs[1].retryCount).toBe(1);
  });
  it("never starts a request after cancellation or without context/token budget", async () => {
    const input = fixture(); const controller = new AbortController(); controller.abort();
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    await expect(runAgent({ ...input, signal: controller.signal, promptVersion: "test" })).rejects.toMatchObject({ type: "aborted" });
    await expect(runAgent({ ...input, budget: new AgentBudget({ maxTotalTokens: 1 }), promptVersion: "test" })).rejects.toMatchObject({ type: "agent_budget" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("预算不足时说明具体额度缺口，便于区分「没发请求」和「服务商失败」", async () => {
    const input = fixture();
    const fetchMock = vi.fn(); vi.stubGlobal("fetch", fetchMock);
    const error = await runAgent({ ...input, budget: new AgentBudget({ maxTotalTokens: 100 }), promptVersion: "test" })
      .then(() => undefined, (caught: Error & { type?: string }) => caught);
    expect(error?.type).toBe("agent_budget");
    expect(error?.message).toContain("请求未发出");
    expect(error?.message).toContain("本回合上限 100");
    expect(error?.message).toContain("输出上限");
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("preserves usage emitted after finish_reason in streaming responses", async () => {
    const input = fixture(); input.config.streaming = true;
    const data = [{ choices: [{ delta: { content: '{"narration":"开门。","proposedEvents":[]}' }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 123, completion_tokens: 17, prompt_tokens_details: { cached_tokens: 100 } } }];
    vi.stubGlobal("fetch", vi.fn(async () => new Response(data.map(v => `data: ${JSON.stringify(v)}\n\n`).join("") + "data: [DONE]\n\n")));
    const parts: string[] = [];
    const result = await runAgent({ ...input, task: "narration", promptVersion: "test", onDelta: d => parts.push(d) });
    expect(parts.join("")).toBe("开门。");
    expect(result.logs[0].usage).toMatchObject({ promptTokens: 123, completionTokens: 17, cachedReadTokens: 100 });
  });
  it.each(["native", "json"] as const)("keeps final narration streaming after %s tool-only steps", async protocol => {
    const input = fixture(); input.config.streaming = true;
    if (protocol === "json") input.config.modelProfile.supportsTools = false;
    const sse = (chunks: unknown[]) => new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
    const fetchMock = vi.fn().mockResolvedValueOnce(sse([
      { choices: [{ delta: protocol === "native" ? { tool_calls: [{ index: 0, ...call() }] } : { content: JSON.stringify({ toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] }) }, finish_reason: protocol === "native" ? "tool_calls" : "stop" }] },
      { choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } },
    ])).mockResolvedValueOnce(sse([
      { choices: [{ delta: { content: '{"narration":"开' } }] },
      { choices: [{ delta: { content: '门。","proposedEvents":[]}' }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 130, completion_tokens: 20 } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const parts: string[] = [];
    const result = await runAgent({ ...input, task: "narration", promptVersion: "test", onDelta: delta => parts.push(delta) });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).stream)).toEqual([true, true]);
    expect(input.tools.execute).toHaveBeenCalledTimes(1);
    expect(parts.join("")).toBe("开门。");
    expect(JSON.parse(result.content).narration).toBe("开门。");
    expect(result.logs[1].usage).toMatchObject({ promptTokens: 130, completionTokens: 20 });
  });
  it("cancels while a local read is pending without starting another model request", async () => {
    const input = fixture(); const controller = new AbortController();
    let started!: () => void; const ready = new Promise<void>(resolve => { started = resolve; });
    input.tools.execute = vi.fn(() => { started(); return new Promise(() => {}); });
    const fetchMock = vi.fn(async () => response(null, [call()])); vi.stubGlobal("fetch", fetchMock);
    const pending = runAgent({ ...input, promptVersion: "test", signal: controller.signal });
    await ready; controller.abort();
    await expect(pending).rejects.toMatchObject({ type: "aborted" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("records invalid terminal JSON with usage and repairs only that role once", async () => {
    const input = fixture();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(response("bad-json")).mockResolvedValueOnce(response({ findings: [] })));
    const result = await runAgent({ ...input, promptVersion: "test", validateFinal: text => JSON.parse(text) });
    expect(result.logs.map(log => log.status)).toEqual(["error", "success"]);
    expect(result.logs[0].usage.promptTokens).toBe(100);
    expect(result.logs[0].errorType).toBe("invalid_json");
  });
  it("unknown provider usage remains unknown in persisted accounting", async () => {
    const input = fixture();
    vi.stubGlobal("fetch", vi.fn(async () => response({ done: true }, undefined, {})));
    const result = await runAgent({ ...input, promptVersion: "test" });
    expect(result.logs[0].usage.promptTokens).toBeUndefined();
    expect(result.logs[0].usageEstimated).toBe(true);
  });
});
