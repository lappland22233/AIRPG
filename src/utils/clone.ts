/**
 * 纯数据深拷贝（共享工具层）。
 *
 * 优先 `structuredClone`（语义无损：保留 `NaN`/`Infinity`、`undefined` 字段、`Date`/`Map`/`Set`），
 * 只在遇到不可结构化克隆的对象（Vue/Pinia 响应式代理）时回退 JSON 往返——
 * 该回退路径会丢 `undefined` 字段并把非有限数变成 `null`，属已知语义损失。
 *
 * `@/db/clone` 是同实现的兼容转发（历史调用方较多）。
 */

export function deepClone<T>(value: T): T {
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(value);
    } catch {
      /* 不可结构化克隆（响应式代理等）→ 回退 JSON 往返 */
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}
