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
import { isElectronEnvironment } from "./electron-fetch-proxy";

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

/** 桌面端仅保存加密密钥。Web 仍按设置页说明保存明文。 */
export async function encryptApiKey(plaintext: string): Promise<string> {
  const api = getElectronAPI();
  if (!api && !isElectronEnvironment()) return plaintext;
  const encrypted = await api?.encryptSecret(plaintext).catch(() => null);
  if (encrypted) return ENCRYPTED_PREFIX + encrypted;
  throw new Error("系统密钥存储不可用，无法加密保存 API Key。请取消本地保存，使用当前会话密钥。");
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
const memoryKeys = new Map<string, { key: string; encryptedSource?: string }>();
let cacheGeneration = 0;

export function getMemoryKey(configId: string): string | undefined {
  return memoryKeys.get(configId)?.key;
}

export function setMemoryKey(configId: string, key: string, encryptedSource?: string): void {
  if (key && !isEncryptedKey(key)) memoryKeys.set(configId, { key, encryptedSource });
}

export function clearMemoryKey(configId: string): void {
  memoryKeys.delete(configId);
}

export function clearAllMemoryKeys(): void {
  cacheGeneration++;
  memoryKeys.clear();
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
  const cached = memoryKeys.get(config.id);
  if (config.apiKeyStorage === "local" && config.apiKey) {
    if (!isEncryptedKey(config.apiKey)) return config.apiKey;
    return !cached?.encryptedSource || cached.encryptedSource === config.apiKey ? cached?.key ?? "" : "";
  }
  return !cached?.encryptedSource ? cached?.key ?? "" : "";
}

/** 解密持久密钥并按原始密文标记缓存，供同一配置的同步请求使用。 */
export async function resolveApiKeyAsync(config: AiConfig): Promise<string> {
  const cached = resolveApiKey(config);
  if (cached || config.apiKeyStorage !== "local" || !config.apiKey || !isEncryptedKey(config.apiKey)) return cached;
  const generation = cacheGeneration;
  const decrypted = await decryptApiKey(config.apiKey);
  if (generation !== cacheGeneration) return "";
  if (decrypted && !isEncryptedKey(decrypted)) {
    setMemoryKey(config.id, decrypted, config.apiKey);
    return decrypted;
  }
  return "";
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
