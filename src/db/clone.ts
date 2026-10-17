/**
 * 纯数据领域对象的深拷贝。
 *
 * 优先 `structuredClone`（P2-18）：语义无损——保留 `NaN`/`Infinity`、`undefined`
 * 字段、`Date`/`Map`/`Set`；失败时回退 JSON 往返（该路径会丢 `undefined`、把
 * 非有限数变成 `null`，仅在遇到不可结构化克隆的对象时发生）。
 *
 * 为什么需要回退：Vue/Pinia 的响应式代理是 Proxy，structuredClone 对其抛 DataCloneError；
 * 本函数正是「Vue 世界 → 存储世界」的解代理边界。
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
