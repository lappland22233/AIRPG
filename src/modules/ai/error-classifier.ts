/**
 * AI 错误分类：把网络/HTTP/解析错误映射为可理解的错误类型与用户提示。
 * 安全：供应商原始错误信息必须脱敏后展示（可能包含密钥/内部地址）。
 */

import { AiServiceError, type AiErrorType } from "@/types/ai";

const ERROR_MESSAGES: Record<AiErrorType, string> = {
  timeout: "请求超时。请检查网络或增大超时时间后重试。",
  aborted: "请求已取消。",
  network: "网络连接失败。请检查网络连接。",
  cors: "浏览器拒绝了跨域请求（CORS）。该服务商可能不允许浏览器直连，请更换支持 CORS 的服务地址或自建代理。",
  http_400: "请求被拒绝（400）。请检查模型名称与参数是否被服务商支持。",
  http_401: "API Key 无效或已过期（401）。请检查密钥配置。",
  http_403: "没有访问权限（403）。请检查账户权限或密钥范围。",
  http_404: "接口地址不存在（404）。请检查 API Base URL 与模型名称。",
  http_429: "请求过于频繁或额度不足（429）。请稍后重试或检查账户额度。",
  http_5xx: "服务商内部错误（5xx）。请稍后重试。",
  empty_response: "服务商返回了空内容。请重试或更换模型。",
  invalid_json: "服务商返回的内容不是有效 JSON。请重试或关闭 JSON 模式。",
  truncated_output: "输出被 Token 上限截断。请增大最大输出 Token 或缩短上下文。",
  schema_violation: "输出结构不符合约定 Schema。请重试或更换模型。",
  unsupported_param: "服务商不支持请求中的某个参数。请调整模型能力配置。",
  context_overflow: "上下文超出模型窗口。请降低上下文预算或更换模型。",
  agent_budget: "本回合 Agent 预算已耗尽，未完成的提议不会提交",
  unknown: "发生未知错误。请查看诊断信息。",
};

export function errorMessage(type: AiErrorType): string {
  return ERROR_MESSAGES[type];
}

/** 是否可重试（aborted 是用户主动取消，不应重试） */
export function isRetryable(type: AiErrorType): boolean {
  return type === "timeout" || type === "network" || type === "http_429" || type === "http_5xx";
}

/** 从 HTTP 状态码分类 */
export function classifyHttpStatus(status: number): AiErrorType {
  if (status === 400) return "http_400";
  if (status === 401) return "http_401";
  if (status === 403) return "http_403";
  if (status === 404) return "http_404";
  if (status === 429) return "http_429";
  if (status >= 500) return "http_5xx";
  return "unknown";
}

/**
 * 错误摘要**白名单化**（P2-11）：不再回显供应商原文（原文可能包含密钥、内部地址、
 * 回显的请求头），只暴露可安全披露的信息：是否含疑似密钥片段、HTTP 状态码。
 *
 * 旧实现是「黑名单式」正则替换（长度 <8 的 key 不替换、customHeaders 里的密钥、
 * 成功响应正文都不在替换范围），存在边界缺口。
 */
export function sanitizeErrorMessage(message: string, apiKey?: string): string {
  const parts = ["供应商错误详情已省略（脱敏白名单，不回显原文）"];
  const status = /\b([45]\d\d)\b/.exec(message)?.[1];
  if (status) parts.push(`HTTP ${status}`);
  const keyLikePattern = /sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{30,}|Bearer\s+[A-Za-z0-9._-]{8,}|api[-_]?key["'\s:=]+[A-Za-z0-9._-]{8,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}/i;
  const containsApiKey = !!apiKey && apiKey.length >= 8 && message.includes(apiKey);
  if (keyLikePattern.test(message) || containsApiKey) parts.push("原文含疑似密钥片段，已剔除");
  return parts.join("；");
}

/** 我们自己撰写的分类文案：可原样透出（不需要二次脱敏） */
const CURATED_MESSAGES: ReadonlySet<string> = new Set(Object.values(ERROR_MESSAGES));

/**
 * 统一错误构造（所有对外错误都必须经过这里）。
 * - 已是 `AiServiceError`：消息若出自我们的分类文案则原样返回，否则**二次脱敏**
 *   （此前直通不脱敏，供应商原文可能带密钥/内部地址）；
 * - 其余未知错误：只给分类文案 + 白名单摘要，绝不回显原文。
 */
export function toAiError(error: unknown, apiKey?: string): AiServiceError {
  if (error instanceof AiServiceError) {
    if (CURATED_MESSAGES.has(error.message)) return error;
    return new AiServiceError(error.type, sanitizeErrorMessage(error.message, apiKey), error.status, error.retryable);
  }
  if (error instanceof DOMException) {
    if (error.name === "AbortError") return new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
    if (error.name === "TimeoutError") return new AiServiceError("timeout", errorMessage("timeout"), undefined, true);
  }
  if (error instanceof TypeError) {
    // fetch 网络层失败在浏览器/Node 中表现为 TypeError；按 message 区分网络/CORS/编程错误，
    // 避免把「读取 undefined 属性」这类编程 bug 误判为可重试的网络错误而无限重试。
    const raw = error.message ?? "";
    if (/cors|cross-origin|access-control/i.test(raw)) {
      return new AiServiceError("cors", errorMessage("cors"), undefined, true);
    }
    if (/failed to fetch|fetch failed|networkerror|network|load failed|connection|socket|dns|econnrefused|enotfound|etimedout|fetch/i.test(raw)) {
      return new AiServiceError("network", errorMessage("network"), undefined, true);
    }
    return new AiServiceError("unknown", `${errorMessage("unknown")}（${sanitizeErrorMessage(raw, apiKey)}）`, undefined, false);
  }
  const raw = (error as Error)?.message ?? String(error);
  const summary = sanitizeErrorMessage(raw, apiKey);
  const status = /\b([45]\d\d)\b/.exec(raw)?.[1];
  return new AiServiceError("unknown", `${errorMessage("unknown")}（${summary}）`, status ? Number(status) : undefined, false);
}
