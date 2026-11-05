/**
 * 阶段三「AI 契约与提示词优化」回归测试。
 *
 * 锁定本阶段各实施项的行为契约，防止后续回退：
 * - A1 importance 全链路归一为字符串等级 S/A/B/C（数值→等级为内部转换兜底）
 * - B4 God 模式结构化替换：目标缺失即 throw（防静默失效）
 * - C8 error-classifier：aborted 不可重试；TypeError 按 message 区分网络/CORS/编程错误
 * - C11 extractJsonPayload 家族：尾逗号剥离 + 截断补全（与 trade-service 共享）
 * - C12 sse-parser：\r\n 增量归一 + Gemini usageMetadata + JSON 解析错误计数
 * - C13 openai-compatible：finish_reason==="length" 优先判为 truncated_output
 * - C14 token-stats 缓存价缺省标未知（不回退高估）；agent-runtime account 多退少补
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { normalizeImportance, parseStoryResponse } from "@/modules/ai/output-validator";
import { applyPromptVariants } from "@/modules/ai/prompts/shared";
import { isRetryable, toAiError } from "@/modules/ai/error-classifier";
import { stripTrailingCommas, repairTruncatedJson } from "@/modules/ai/output-schema";
import {
  SseParser,
  normalizeUsage,
  extractDeltaFromChunk,
  getSseJsonParseErrorCount,
  resetSseJsonParseErrors,
} from "@/modules/ai/sse-parser";
import { OpenAICompatibleAdapter } from "@/modules/ai/providers/openai-compatible";
import { estimateCost } from "@/modules/ai/token-stats";
import { AgentBudget } from "@/modules/ai/agent-runtime";
import type { ModelProfile } from "@/types/ai";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const profile = (overrides: Partial<ModelProfile> = {}): ModelProfile => ({
  id: "p", providerId: "openai-compatible", modelName: "m",
  supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: false,
  currency: "USD", ...overrides,
});

describe("A1 importance 归一为字符串等级", () => {
  it("数值 0-1 按阈值映射为 S/A/B/C，字符串等级直通，非法值兜底 C", () => {
    expect(normalizeImportance(0.9)).toBe("S");
    expect(normalizeImportance(0.85)).toBe("S");
    expect(normalizeImportance(0.7)).toBe("A");
    expect(normalizeImportance(0.6)).toBe("A");
    expect(normalizeImportance(0.5)).toBe("B");
    expect(normalizeImportance(0.3)).toBe("B");
    expect(normalizeImportance(0.1)).toBe("C");
    // 字符串等级：大小写/空白容错，直通
    expect(normalizeImportance("a")).toBe("A");
    expect(normalizeImportance(" S ")).toBe("S");
    // 非法/缺失 → 兜底 C（不抛错、不虚构高等级）
    expect(normalizeImportance(undefined)).toBe("C");
    expect(normalizeImportance("nonsense")).toBe("C");
    expect(normalizeImportance(Number.NaN)).toBe("C");
  });

  it("端到端：模型返回数值 importance，解析后归一为等级字符串（schema 只认字符串枚举）", () => {
    const response = parseStoryResponse(
      JSON.stringify({
        narration: "海雾弥漫，码头传来钟声。",
        proposedEvents: [
          { type: "GOLD_CHANGED", payload: { delta: 1 }, reason: "赠予", importance: 0.9 },
          { type: "GOLD_CHANGED", payload: { delta: 2 }, reason: "赏钱", importance: 0.1 },
        ],
      }),
    );
    expect(response.proposedEvents[0].importance).toBe("S");
    expect(response.proposedEvents[1].importance).toBe("C");
  });
});

describe("B4 God 模式结构化替换：目标缺失即 throw", () => {
  it("命中目标时替换；目标不存在时抛错（防指令静默失效）", () => {
    expect(applyPromptVariants("你好世界", [{ target: "世界", replacement: "旅人", label: "t" }])).toBe("你好旅人");
    expect(() =>
      applyPromptVariants("你好", [{ target: "缺失目标", replacement: "x", label: "god/缺失" }]),
    ).toThrow(/替换目标缺失/);
    // 多个替换里只要有一个目标缺失就抛错（不会静默跳过）
    expect(() =>
      applyPromptVariants("甲乙", [
        { target: "甲", replacement: "A", label: "ok" },
        { target: "丙", replacement: "C", label: "missing" },
      ]),
    ).toThrow(/替换目标缺失/);
  });
});

describe("C8 error-classifier：aborted 不重试 + TypeError 区分", () => {
  it("aborted/truncated_output 不可重试，network/timeout 可重试", () => {
    expect(isRetryable("aborted")).toBe(false);
    expect(isRetryable("truncated_output")).toBe(false);
    expect(isRetryable("network")).toBe(true);
    expect(isRetryable("timeout")).toBe(true);
  });

  it("TypeError 按 message 区分：编程错误归 unknown（不重试），网络/CORS 各自归类", () => {
    const programming = toAiError(new TypeError("Cannot read properties of undefined (reading 'x')"));
    expect(programming.type).toBe("unknown");
    expect(programming.retryable).toBe(false);

    const network = toAiError(new TypeError("Failed to fetch"));
    expect(network.type).toBe("network");
    expect(network.retryable).toBe(true);

    const cors = toAiError(new TypeError("blocked by CORS policy"));
    expect(cors.type).toBe("cors");
  });
});

describe("C11 宽容 JSON：尾逗号剥离 + 截断补全", () => {
  it("stripTrailingCommas 去掉对象/数组结尾多余逗号", () => {
    expect(stripTrailingCommas('{"a":1,}')).toBe('{"a":1}');
    expect(stripTrailingCommas("[1,2,3,]")).toBe("[1,2,3]");
    expect(stripTrailingCommas('{"a":[1,2,],"b":2,}')).toBe('{"a":[1,2],"b":2}');
  });

  it("repairTruncatedJson 补全被 Token 上限截断的 JSON", () => {
    expect(repairTruncatedJson('{"a":"unclosed')).toBe('{"a":"unclosed"}');
    expect(repairTruncatedJson('{"a":1,"b":')).toBe('{"a":1,"b":null}');
    expect(repairTruncatedJson('{"list":[1,2')).toBe('{"list":[1,2]}');
  });

  it("端到端：尾逗号响应仍可被 parseStoryResponse 解析", () => {
    const response = parseStoryResponse('{"narration":"海雾。","proposedEvents":[],}');
    expect(response.narration).toBe("海雾。");
    expect(response.proposedEvents).toEqual([]);
  });
});

describe("C12 sse-parser：\\r\\n 归一 + Gemini usage + 错误计数", () => {
  it("增量归一 \\r\\n（含跨 chunk 边界），避免 O(n²) 与漏解析", () => {
    const parser = new SseParser();
    expect(parser.feed('data: {"a":1}\r\n\r\n')).toEqual([{ data: '{"a":1}' }]);
    // 跨 chunk 的 \r | \n 边界
    const split = new SseParser();
    expect(split.feed('data: {"b":2}\r')).toEqual([]);
    expect(split.feed("\n\r\n")).toEqual([{ data: '{"b":2}' }]);
  });

  it("normalizeUsage 支持 Gemini usageMetadata；extractDeltaFromChunk 读取 usageMetadata", () => {
    expect(normalizeUsage({ promptTokenCount: 10, candidatesTokenCount: 5, cachedContentTokenCount: 3 }))
      .toMatchObject({ promptTokens: 10, completionTokens: 5, cachedReadTokens: 3 });
    const chunk = extractDeltaFromChunk('{"usageMetadata":{"promptTokenCount":7,"candidatesTokenCount":2}}');
    expect(chunk.usage).toEqual({ promptTokenCount: 7, candidatesTokenCount: 2 });
    expect(normalizeUsage(chunk.usage)).toMatchObject({ promptTokens: 7, completionTokens: 2 });
  });

  it("坏流 JSON 解析失败被计数（不再完全静默吞错）", () => {
    resetSseJsonParseErrors();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    extractDeltaFromChunk("{ this is not json");
    expect(getSseJsonParseErrorCount()).toBe(1);
    extractDeltaFromChunk("{ still broken");
    expect(getSseJsonParseErrorCount()).toBe(2);
    resetSseJsonParseErrors();
    expect(getSseJsonParseErrorCount()).toBe(0);
    warn.mockRestore();
  });
});

describe("C13 openai-compatible：finish_reason=length 优先判为截断", () => {
  it("finish_reason==='length' → truncated_output（而非 empty_response，且不可重试）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: '{"narration":"被截断的半截' }, finish_reason: "length" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    ));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: "https://api.example.com/v1", apiKey: "sk-test-key" });
    const error = await adapter
      .chat({ model: "m", messages: [{ role: "user", content: "hi" }], jsonMode: true, stream: false, apiKey: "sk-test-key", baseUrl: "https://api.example.com/v1", timeoutMs: 5000 })
      .then(() => undefined, (caught: { type?: string; retryable?: boolean }) => caught);
    expect(error?.type).toBe("truncated_output");
    expect(error?.retryable).toBe(false);
  });

  it("空内容且无 length 标记 → empty_response（可重试），与截断区分", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), { status: 200, headers: { "Content-Type": "application/json" } }),
    ));
    const adapter = new OpenAICompatibleAdapter({ baseUrl: "https://api.example.com/v1", apiKey: "sk-test-key" });
    const error = await adapter
      .chat({ model: "m", messages: [{ role: "user", content: "hi" }], jsonMode: true, stream: false, apiKey: "sk-test-key", baseUrl: "https://api.example.com/v1", timeoutMs: 5000 })
      .then(() => undefined, (caught: { type?: string }) => caught);
    expect(error?.type).toBe("empty_response");
  });
});

describe("C14 缓存价缺省标未知 + account 多退少补", () => {
  it("有 cachedReadTokens 但未配置 cachedInputPrice → cachedInput 未知（不回退到 inputPrice 高估）", () => {
    const cost = estimateCost(
      { promptTokens: 1000, completionTokens: 200, cachedReadTokens: 600 },
      profile({ inputPrice: 0.01, outputPrice: 0.03 }),
    );
    expect(cost.cachedInput).toBeUndefined();
    expect(cost.input).toBeCloseTo(0.004); // (1000-600)/1000 * 0.01
    // 配置了缓存价才计入
    const withPrice = estimateCost(
      { promptTokens: 1000, completionTokens: 200, cachedReadTokens: 600 },
      profile({ inputPrice: 0.01, outputPrice: 0.03, cachedInputPrice: 0.002 }),
    );
    expect(withPrice.cachedInput).toBeCloseTo(0.0012); // 600/1000 * 0.002
  });

  it("account：供应商完整报告用量时多退少补；用量不完整则保守保留预扣", () => {
    const budget = new AgentBudget({ maxTotalTokens: 100000 });
    budget.claim("narration", 100, 50); // 预扣 150（narration 无后续阶段预留）
    expect(budget.tokens).toBe(150);
    // 实际 100 < 预扣 150 → 退还 50
    budget.account({ promptTokens: 80, completionTokens: 20 }, 150);
    expect(budget.tokens).toBe(100);
    // 用量不完整（缺 completionTokens）→ 保守保留，不变
    budget.account({ promptTokens: 80 }, 150);
    expect(budget.tokens).toBe(100);
    // 实际 300 > 预扣 150 → 补扣 150
    budget.account({ promptTokens: 200, completionTokens: 100 }, 150);
    expect(budget.tokens).toBe(250);
  });
});
