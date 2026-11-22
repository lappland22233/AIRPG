/**
 * 供应商适配器注册表：默认 OpenAI 兼容适配器 + 可扩展注册（插件可注册新适配器）。
 */

import type { AiConfig, AiProviderAdapter } from "@/types/ai";
import { isEncryptedKey } from "../secure-config";
import { OpenAICompatibleAdapter } from "./openai-compatible";

type AdapterFactory = (config: AiConfig) => AiProviderAdapter;

const factories = new Map<string, AdapterFactory>();

factories.set("openai-compatible", (config) => new OpenAICompatibleAdapter({ baseUrl: config.apiBaseUrl, apiKey: isEncryptedKey(config.apiKey) ? "" : config.apiKey ?? "" }));

/** 注册适配器（插件需 aiProvider:register 权限，阶段 7 接入权限校验） */
export function registerAdapter(id: string, factory: AdapterFactory): void {
  factories.set(id, factory);
}

/** 反注册适配器（插件停用/卸载时回滚） */
export function unregisterAdapter(id: string): void {
  factories.delete(id);
}

export function hasAdapter(id: string): boolean {
  return factories.has(id);
}

export function listAdapters(): string[] {
  return [...factories.keys()];
}

/** 按配置创建适配器，避免误将其他供应商请求发往兼容接口。 */
export function createAdapter(config: AiConfig): AiProviderAdapter {
  const factory = factories.get(config.providerName);
  if (!factory) throw new Error(`AI 适配器「${config.providerName}」未注册，请启用对应插件或选择已注册的适配器。`);
  return factory(config);
}
