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
  unknown: "发生未知错误。请查看诊断信息。",
};

export function errorMessage(type: AiErrorType): string {
  return ERROR_MESSAGES[type];
}

/** 是否可重试 */
export function isRetryable(type: AiErrorType): boolean {
  return type === "timeout" || type === "network" || type === "http_429" || type === "http_5xx" || type === "aborted";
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

/** 脱敏：移除可能的密钥片段 */
export function sanitizeErrorMessage(message: string, apiKey?: string): string {
  let safe = message;
  if (apiKey && apiKey.length >= 8) {
    safe = safe.split(apiKey).join("***");
  }
  // 常见密钥样式脱敏（sk-...、Bearer ...）
  safe = safe.replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***");
  safe = safe.replace(/Bearer\s+[A-Za-z0-9._-]{8,}/gi, "Bearer ***");
  return safe.slice(0, 500);
}

/** 统一错误构造 */
export function toAiError(error: unknown, apiKey?: string): AiServiceError {
  if (error instanceof AiServiceError) return error;
  if (error instanceof DOMException) {
    if (error.name === "AbortError") return new AiServiceError("aborted", errorMessage("aborted"), undefined, false);
    if (error.name === "TimeoutError") return new AiServiceError("timeout", errorMessage("timeout"), undefined, true);
  }
  if (error instanceof TypeError) {
    // fetch 网络层失败（含 CORS 预检失败）在浏览器中表现为 TypeError
    return new AiServiceError("network", errorMessage("network"), undefined, true);
  }
  const message = sanitizeErrorMessage((error as Error)?.message ?? String(error), apiKey);
  return new AiServiceError("unknown", message, undefined, false);
}
