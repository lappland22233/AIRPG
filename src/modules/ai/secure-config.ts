/**
 * 安全配置：API Key 的保存策略与脱敏。
 * 铁律：密钥默认仅会话内存；只有用户明确选择"本地保存"才写入 IndexedDB；
 * 导出存档、日志、错误信息一律不含完整密钥。
 */

import type { AiConfig } from "@/types/ai";

const KEY_STORAGE_PREFIX = "lappland:ai-key:";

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

/** 本地保存（用户显式选择；仍提示风险） */
export function saveKeyLocally(configId: string, key: string): void {
  try {
    localStorage.setItem(KEY_STORAGE_PREFIX + configId, key);
  } catch {
    /* 存储不可用时退化为内存 */
    memoryKeys.set(configId, key);
  }
}

export function loadKeyLocally(configId: string): string | undefined {
  try {
    return localStorage.getItem(KEY_STORAGE_PREFIX + configId) ?? undefined;
  } catch {
    return undefined;
  }
}

/** 清除本地保存的密钥（仅 localStorage；不清除会话内存密钥） */
export function clearKeyLocally(configId: string): void {
  try {
    localStorage.removeItem(KEY_STORAGE_PREFIX + configId);
  } catch {
    /* 忽略 */
  }
}

/** 同时清除本地与内存密钥（删除配置时使用） */
export function clearKeyEverywhere(configId: string): void {
  clearKeyLocally(configId);
  memoryKeys.delete(configId);
}

/** 解析生效密钥：本地保存 > 会话内存 */
export function resolveApiKey(config: AiConfig): string {
  if (config.apiKeyStorage === "local") {
    return config.apiKey ?? loadKeyLocally(config.id) ?? "";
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
