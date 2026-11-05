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

/** 钩子单次执行超时（毫秒） */
const HOOK_TIMEOUT_MS = 1000;
/** promptAddendum 合并后最大字符数 */
const MAX_ADDENDUM_LENGTH = 500;

export interface NarrativeHookRunResult extends NarrativeHookResult {
  /** 执行失败的钩子 ID 及原因 */
  failures?: Array<{ hookId: string; reason: string }>;
}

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

/** 带超时的 Promise 包装 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时 (${ms}ms)`)), ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

/** 运行某阶段的全部钩子；单个钩子异常/超时被隔离，不影响其它钩子与主流程。 */
export async function runNarrativeHooks(
  phase: NarrativeHookPhase,
  payload: NarrativeHookPayload,
): Promise<NarrativeHookRunResult> {
  const merged: NarrativeHookRunResult = {};
  const failures: Array<{ hookId: string; reason: string }> = [];

  for (const hook of listNarrativeHooks(phase)) {
    try {
      const result = await withTimeout(
        Promise.resolve(hook.handler(payload)),
        HOOK_TIMEOUT_MS,
        `叙事钩子 ${hook.id}`,
      );
      if (!result) continue;
      if (result.promptAddendum) {
        merged.promptAddendum = merged.promptAddendum
          ? `${merged.promptAddendum}\n${result.promptAddendum}`
          : result.promptAddendum;
      }
      if (result.narration) merged.narration = result.narration;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[worldloom] 叙事钩子 ${hook.id} 执行失败：`, reason);
      failures.push({ hookId: hook.id, reason });
    }
  }

  // promptAddendum 长度上限截断
  if (merged.promptAddendum && merged.promptAddendum.length > MAX_ADDENDUM_LENGTH) {
    console.warn(
      `[worldloom] promptAddendum 超过 ${MAX_ADDENDUM_LENGTH} 字符，已截断（原始 ${merged.promptAddendum.length} 字符）`,
    );
    merged.promptAddendum = merged.promptAddendum.slice(0, MAX_ADDENDUM_LENGTH);
  }

  if (failures.length > 0) merged.failures = failures;
  return merged;
}
