/**
 * 记忆抽取器注册表（插件扩展点 memoryExtractor）。
 * 与核心抽取器合并；插件抽取器异常被隔离，不影响核心抽取。
 */

import type { Disposable, GameEvent, MemoryExtractorDefinition, MemoryRecordInput, StateReader } from "@/types";

const extractors = new Map<string, MemoryExtractorDefinition>();

export function registerMemoryExtractor(def: MemoryExtractorDefinition): Disposable {
  extractors.set(def.id, def);
  return {
    dispose() {
      extractors.delete(def.id);
    },
  };
}

/** 反注册记忆抽取器 */
export function unregisterMemoryExtractor(id: string): void {
  extractors.delete(id);
}

export function listMemoryExtractors(): MemoryExtractorDefinition[] {
  return [...extractors.values()];
}

/** 运行全部插件抽取器；单个异常被隔离 */
export function runPluginExtractors(events: GameEvent[], ctx: StateReader): MemoryRecordInput[] {
  const out: MemoryRecordInput[] = [];
  for (const extractor of extractors.values()) {
    try {
      out.push(...extractor.extract(events, ctx));
    } catch (error) {
      console.warn(`[worldloom] 记忆抽取器 ${extractor.id} 执行失败：`, error);
    }
  }
  return out;
}
