/**
 * 稳定序列化（P3 重复实现合并；阶段一 P1-5 扩展）：
 * 对象键排序后序列化，保证同一逻辑内容得到同一字符串。
 * 用途：校验和（`db/checksum`）、提议去重键（`proposal-verifier`）等。
 *
 * 与原生 `JSON.stringify` 的差异（都是「不同内容不得撞出同一摘要」的必要条件）：
 * - 键顺序不影响结果；数组顺序保留（顺序有意义）。
 * - 非有限数显式编码为 `{$number:"NaN"|"Infinity"|"-Infinity"}`：
 *   `JSON.stringify(NaN)` → `null`，会让 `{hp:NaN}` 与 `{hp:null}` 得到同一摘要。
 * - `Date` → `{$date: iso}`、`Map` → `{$map: 排序 entries}`、`Set` → `{$set: 排序值}`：
 *   原生序列化会把它们统统变成 `{}`（Map/Set）或字符串（Date），同样撞摘要。
 * - 未知类实例抛错：字段布局由类内部决定，序列化结果不可预期，静默降级会掩盖数据损坏。
 * - 循环引用抛错：`JSON.stringify` 也抛，但这里给出明确定位信息。
 * - 普通对象里以 `$` 开头的键转义为 `$$…`：否则 `{ $date: "…" }` 会与真正的
 *   `Date` 撞出同一摘要（转义可逆：去掉一个前导 `$` 即还原）。
 */

/** 稳定序列化选项 */
export interface StableStringifyOptions {
  /**
   * 遇到未知类实例时抛错（默认 `true`）。
   * 设为 `false` 时退化为「按键排序的普通对象」处理（仅用于展示等非安全场景）。
   */
  strictClass?: boolean;
}

export function stableStringify(value: unknown, options: StableStringifyOptions = {}): string {
  return JSON.stringify(sortValue(value, new WeakSet<object>(), options.strictClass !== false));
}

/** 以稳定序列化结果排序（Map/Set 的键序不影响摘要） */
function compareStable(left: unknown, right: unknown): number {
  const a = JSON.stringify(left) ?? "";
  const b = JSON.stringify(right) ?? "";
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortValue(value: unknown, seen: WeakSet<object>, strictClass: boolean): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      return { $number: Number.isNaN(value) ? "NaN" : value > 0 ? "Infinity" : "-Infinity" };
    }
    return value;
  }
  // 循环引用检测：只追踪「当前祖先链」，兄弟节点共享同一对象（DAG）是合法的。
  if (seen.has(value)) {
    throw new Error("stableStringify：检测到循环引用，无法计算稳定的序列化结果");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sortValue(item, seen, strictClass));
    }
    if (value instanceof Date) {
      const time = value.getTime();
      return { $date: Number.isNaN(time) ? null : value.toISOString() };
    }
    if (value instanceof Map) {
      const entries = [...value.entries()].map(([key, item]) => [
        sortValue(key, seen, strictClass),
        sortValue(item, seen, strictClass),
      ]);
      entries.sort((a, b) => compareStable(a[0], b[0]));
      return { $map: entries };
    }
    if (value instanceof Set) {
      const items = [...value.values()].map((item) => sortValue(item, seen, strictClass));
      items.sort(compareStable);
      return { $set: items };
    }
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto !== Object.prototype && proto !== null && strictClass) {
      const name = (value as { constructor?: { name?: string } }).constructor?.name ?? "(匿名类)";
      throw new Error(`stableStringify：不支持的类实例 ${name}，无法计算稳定的序列化结果`);
    }
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      // `$` 前缀是类型标记的保留命名空间，普通对象的同名键必须转义，避免与 Date/Map/Set/非有限数撞摘要
      sorted[key.startsWith("$") ? `$${key}` : key] = sortValue(source[key], seen, strictClass);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}
