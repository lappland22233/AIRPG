/**
 * 稳定序列化（P3 重复实现合并）：对象键排序后序列化，保证同一逻辑内容得到同一字符串。
 * 用途：校验和（`db/checksum`）、提议去重键（`proposal-verifier`）等。
 *
 * 与 `JSON.stringify` 的差异：键顺序不影响结果。数组顺序保留（顺序有意义）。
 */

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      sorted[key] = sortValue(source[key]);
    }
    return sorted;
  }
  return value;
}
