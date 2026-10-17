/**
 * 供应商适配器注册表：默认 OpenAI 兼容适配器 + 可扩展注册（插件可注册新适配器）。
 */

import type { AiConfig, AiProviderAdapter } from "@/types/ai";
import { OpenAICompatibleAdapter } from "./openai-compatible";

type AdapterFactory = (config: AiConfig) => AiProviderAdapter;

const factories = new Map<string, AdapterFactory>();

factories.set("openai-compatible", (config) => new OpenAICompatibleAdapter({ baseUrl: config.apiBaseUrl, apiKey: config.apiKey ?? "" }));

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

/** 按配置创建适配器；providerName 未注册时回退到 openai-compatible */
export function createAdapter(config: AiConfig): AiProviderAdapter {
  const factory = factories.get(config.providerName) ?? factories.get("openai-compatible")!;
  return factory(config);
}
