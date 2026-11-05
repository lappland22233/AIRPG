/**
 * 安全配置：API Key 的保存策略与脱敏。
 *
 * 存储位置只有两处（P1-7）：
 * - **会话内存**（默认；刷新即失效）；
 * - **IndexedDB 中的 AI 配置记录**（用户显式选择「本地保存」时写入 `AiConfig.apiKey`）——
 *   localStorage 路径已移除，历史遗留的 `worldloom:ai-key:*` 明文键会被一次性清理。
 *
 * Electron 环境下（P2-5）：本地保存的密钥经 safeStorage 加密，存储为 `enc:<base64>` 格式；
 * 读取时经主进程解密到内存。浏览器模式保持明文（风险告知文案已存在）。
 *
 * 导出存档、日志、错误信息一律不含完整密钥。
 */

import type { AiConfig } from "@/types/ai";

/** 加密密钥前缀标记 */
const ENCRYPTED_PREFIX = "enc:";

/** 判断是否为加密存储的密钥 */
export function isEncryptedKey(key: string | undefined): boolean {
  return !!key && key.startsWith(ENCRYPTED_PREFIX);
}

/** 获取 Electron API（安全访问，非 Electron 环境返回 undefined） */
function getElectronAPI(): Window["electronAPI"] | undefined {
  return typeof window !== "undefined" ? window.electronAPI : undefined;
}

/** 是否在 Electron 环境且加密可用 */
export async function isSecureStorageAvailable(): Promise<boolean> {
  const api = getElectronAPI();
  if (!api) return false;
  try {
    return await api.isEncryptionAvailable();
  } catch {
    return false;
  }
}

/** 加密密钥（Electron 下经 safeStorage，浏览器模式返回原文） */
export async function encryptApiKey(plaintext: string): Promise<string> {
  const api = getElectronAPI();
  if (!api) return plaintext;
  try {
    const encrypted = await api.encryptSecret(plaintext);
    if (encrypted) return ENCRYPTED_PREFIX + encrypted;
    return plaintext; // safeStorage 不可用时回退明文
  } catch {
    return plaintext;
  }
}

/** 解密密钥（Electron 下经 safeStorage，浏览器模式或明文直接返回） */
export async function decryptApiKey(stored: string): Promise<string> {
  if (!isEncryptedKey(stored)) return stored;
  const api = getElectronAPI();
  if (!api) return ""; // 非 Electron 环境无法解密
  try {
    const ciphertext = stored.slice(ENCRYPTED_PREFIX.length);
    const decrypted = await api.decryptSecret(ciphertext);
    return decrypted ?? "";
  } catch {
    return "";
  }
}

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
 * 解析生效密钥（同步版本，用于已知明文或内存密钥的场景）：
 * - `local` 策略 → IndexedDB 记录内的 `apiKey`（会话内回退到内存密钥）；
 * - `memory` 策略 → 仅会话内存。
 * 注意：若 apiKey 为加密格式（enc:），同步版本无法解密，需使用 resolveApiKeyAsync。
 */
export function resolveApiKey(config: AiConfig): string {
  if (config.apiKeyStorage === "local") {
    const stored = config.apiKey ?? getMemoryKey(config.id) ?? "";
    // 加密密钥无法同步解密，回退到内存密钥
    if (isEncryptedKey(stored)) return getMemoryKey(config.id) ?? "";
    return stored;
  }
  return getMemoryKey(config.id) ?? "";
}

/**
 * 解析生效密钥（异步版本，支持 Electron safeStorage 解密）。
 * 解密成功后将明文缓存到会话内存，后续请求无需重复解密。
 */
export async function resolveApiKeyAsync(config: AiConfig): Promise<string> {
  if (config.apiKeyStorage === "local") {
    const memoryKey = getMemoryKey(config.id);
    if (memoryKey) return memoryKey;
    const stored = config.apiKey ?? "";
    if (!stored) return "";
    if (isEncryptedKey(stored)) {
      const decrypted = await decryptApiKey(stored);
      if (decrypted) setMemoryKey(config.id, decrypted);
      return decrypted;
    }
    return stored;
  }
  return getMemoryKey(config.id) ?? "";
}

/** 展示用掩码 */
export function maskKey(key: string): string {
  if (!key) return "未设置";
  if (key.length <= 8) return "***";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** 导出入参：白名单模式——仅保留已知安全的请求头，其余全部剔除 */
const SAFE_HEADERS: ReadonlySet<string> = new Set([
  "content-type",
  "accept",
  "accept-language",
  "user-agent",
  "cache-control",
]);

export function stripSecrets(config: AiConfig): AiConfig {
  const clone = JSON.parse(JSON.stringify(config)) as AiConfig;
  delete clone.apiKey;
  if (clone.customHeaders) {
    const safe: Record<string, string> = {};
    for (const [header, value] of Object.entries(clone.customHeaders)) {
      if (SAFE_HEADERS.has(header.toLowerCase())) safe[header] = value;
    }
    clone.customHeaders = safe;
  }
  return clone;
}
