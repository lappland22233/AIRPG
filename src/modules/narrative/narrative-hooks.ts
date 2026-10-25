/**
 * 叙事钩子注册表（插件扩展点 narrativeHook）。
 * 生成前可追加 Prompt 指令；生成后可修订草稿（仅未提交草稿）；重复时给出提示。
 */

import type {
  Disposable,
  NarrativeHookDefinition,
  NarrativeHookPayload,
  NarrativeHookPhase,
  NarrativeHookResult,
} from "@/types";

const hooks = new Map<string, NarrativeHookDefinition>();

export function registerNarrativeHook(def: NarrativeHookDefinition): Disposable {
  hooks.set(def.id, def);
  return {
    dispose() {
      hooks.delete(def.id);
    },
  };
}

/** 反注册叙事钩子 */
export function unregisterNarrativeHook(id: string): void {
  hooks.delete(id);
}

export function listNarrativeHooks(phase?: NarrativeHookPhase): NarrativeHookDefinition[] {
  const all = [...hooks.values()];
  return phase ? all.filter((h) => h.phase === phase) : all;
}

/** 运行某阶段的全部钩子；单个钩子异常被隔离，不影响其它钩子与主流程。 */
export async function runNarrativeHooks(
  phase: NarrativeHookPhase,
  payload: NarrativeHookPayload,
): Promise<NarrativeHookResult> {
  const merged: NarrativeHookResult = {};
  for (const hook of listNarrativeHooks(phase)) {
    try {
      const result = await hook.handler(payload);
      if (!result) continue;
      if (result.promptAddendum) {
        merged.promptAddendum = merged.promptAddendum
          ? `${merged.promptAddendum}\n${result.promptAddendum}`
          : result.promptAddendum;
      }
      if (result.narration) merged.narration = result.narration;
    } catch (error) {
      console.warn(`[worldloom] 叙事钩子 ${hook.id} 执行失败：`, error);
    }
  }
  return merged;
}
