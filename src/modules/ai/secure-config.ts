/**
 * 安全配置：API Key 的保存策略与脱敏。
 *
 * 存储位置只有两处（P1-7）：
 * - **会话内存**（默认；刷新即失效）；
 * - **IndexedDB 中的 AI 配置记录**（用户显式选择「本地保存」时写入 `AiConfig.apiKey`）——
 *   localStorage 路径已移除，历史遗留的 `worldloom:ai-key:*` 明文键会被一次性清理。
 *
 * 导出存档、日志、错误信息一律不含完整密钥。
 */

import type { AiConfig } from "@/types/ai";

/**
 * 旧版本双写时使用的 localStorage 前缀（仅用于清理遗留数据）。
 * 首个为当前命名，其后为更名前的历史前缀——旧明文密钥同样必须被清除。
 */
const LEGACY_KEY_PREFIXES = ["worldloom:ai-key:", "lappland:ai-key:"];

/** 会话内存密钥表（刷新即失效） */
const memoryKeys = new Map<string, string>();

export function getMemoryKey(configId: string): string | undefined {
  return memoryKeys.get(configId);
}

export function setMemoryKey(configId: string, key: string): void {
  memoryKeys.set(configId, key);
}

export function clearMemoryKey(configId: string): void {
  memoryKeys.delete(configId);
}

/**
 * 清理历史遗留的 localStorage 明文密钥（P1-7 / P2-1）。
 * 返回清理条数；localStorage 不可用时静默忽略。
 */
export function clearLegacyLocalKeys(): number {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && LEGACY_KEY_PREFIXES.some((p) => key.startsWith(p))) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
    return keys.length;
  } catch {
    return 0;
  }
}

/** 同时清除会话内存密钥与遗留本地键（删除配置 / 清空本地数据时使用） */
export function clearKeyEverywhere(configId: string): void {
  memoryKeys.delete(configId);
  try {
    for (const prefix of LEGACY_KEY_PREFIXES) localStorage.removeItem(prefix + configId);
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

/**
 * 解析生效密钥：
 * - `local` 策略 → IndexedDB 记录内的 `apiKey`（会话内回退到内存密钥）；
 * - `memory` 策略 → 仅会话内存。
 */
export function resolveApiKey(config: AiConfig): string {
  if (config.apiKeyStorage === "local") {
    return config.apiKey ?? getMemoryKey(config.id) ?? "";
  }
  return getMemoryKey(config.id) ?? "";
}

/** 展示用掩码 */
export function maskKey(key: string): string {
  if (!key) return "未设置";
  if (key.length <= 8) return "***";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** 导出入参：剔除敏感字段 */
export function stripSecrets(config: AiConfig): AiConfig {
  const clone = JSON.parse(JSON.stringify(config)) as AiConfig;
  delete clone.apiKey;
  for (const header of Object.keys(clone.customHeaders)) {
    if (/authorization|api-key|x-api-key/i.test(header)) {
      delete clone.customHeaders[header];
    }
  }
  return clone;
}
