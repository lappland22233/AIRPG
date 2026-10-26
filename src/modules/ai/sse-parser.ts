/**
 * SSE（Server-Sent Events）流式解析：从 ReadableStream 增量提取 data: 行。
 * 兼容 OpenAI Chat Completions 的 stream 格式。
 */

export interface SseEvent {
  data: string;
}

/** 增量解析器：喂入 chunk，产出完整的 SSE data 行 */
export class SseParser {
  private buffer = "";

  feed(chunk: string): SseEvent[] {
    this.buffer = (this.buffer + chunk).replace(/\r\n/g, "\n");
    const events: SseEvent[] = [];
    let separatorIndex: number;
    while ((separatorIndex = this.buffer.indexOf("\n\n")) !== -1) {
      const rawEvent = this.buffer.slice(0, separatorIndex);
      this.buffer = this.buffer.slice(separatorIndex + 2);
      const dataLines: string[] = [];
      for (const line of rawEvent.split("\n")) {
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        // 忽略 event:/id:/retry: 等其他字段
      }
      if (dataLines.length > 0) {
        events.push({ data: dataLines.join("\n") });
      }
    }
    return events;
  }

  /** 流结束：处理残留缓冲区（不含完整分隔符的尾部） */
  flush(): SseEvent[] {
    if (this.buffer.trim().length === 0) {
      this.buffer = "";
      return [];
    }
    const dataLines: string[] = [];
    for (const line of this.buffer.split("\n")) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    this.buffer = "";
    return dataLines.length > 0 ? [{ data: dataLines.join("\n") }] : [];
  }
}

/** 从 SSE data 载荷提取增量文本（OpenAI 格式：choices[0].delta.content） */
export function extractDeltaFromChunk(data: string): {
  delta: string; done: boolean; usage?: unknown;
  toolCalls?: import("@/types/ai").AdapterStreamChunk["toolCalls"]; finishReason?: string;
} {
  if (data.trim() === "[DONE]") return { delta: "", done: true };
  try {
    const json = JSON.parse(data);
    const choice = json.choices?.[0];
    return { delta: choice?.delta?.content ?? "", done: false,
      toolCalls: choice?.delta?.tool_calls, finishReason: choice?.finish_reason ?? undefined, usage: json.usage };
  } catch { return { delta: "", done: false }; }
}

export function extractFromCompletion(json: unknown): {
  content: string; usage?: unknown; toolCalls?: import("@/types/ai").ToolCall[]; finishReason?: string;
} {
  const body = json as { choices?: Array<{ message?: { content?: string; tool_calls?: import("@/types/ai").ToolCall[] }; finish_reason?: string }>; usage?: unknown };
  return { content: body.choices?.[0]?.message?.content ?? "", usage: body.usage,
    toolCalls: body.choices?.[0]?.message?.tool_calls, finishReason: body.choices?.[0]?.finish_reason };
}

/** 归一化供应商用量字段（缺失 = 未知，不得虚构） */
export function normalizeUsage(usage: unknown): {
  promptTokens?: number;
  completionTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
} {
  if (!usage || typeof usage !== "object") return {};
  const u = usage as Record<string, unknown>;
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const promptDetails = (u.prompt_tokens_details ?? u.input_tokens_details) as Record<string, unknown> | undefined;
  return {
    promptTokens: num(u.prompt_tokens) ?? num(u.input_tokens),
    completionTokens: num(u.completion_tokens) ?? num(u.output_tokens),
    // OpenAI: prompt_tokens_details.cached_tokens；Anthropic 风格: cache_read_input_tokens
    cachedReadTokens: num(promptDetails?.cached_tokens) ?? num(u.cache_read_input_tokens),
    cachedWriteTokens: num(u.cache_creation_input_tokens),
  };
}
