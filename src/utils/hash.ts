/**
 * 共享哈希工具（P3 重复实现合并）：FNV-1a 32 位的**唯一实现**。
 *
 * 历史问题：`ai/prompt-builder`、`relations/greetings`、`engine/weekly-quest-engine`、
 * `db/checksum` 各有一份，其中 `greetings` 版不做 `& 0xff` 掩码与循环内 `>>> 0`，
 * 导致同一字符串在不同模块得到不同结果（非 ASCII 输入尤其明显）。
 */

/**
 * FNV-1a 32 位哈希（UTF-16 code unit 逐位）。
 * 始终返回 [0, 2^32) 的无符号整数，对非 ASCII 输入同样稳定。
 */
export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 哈希的十六进制表示（8 位，定长） */
export function fnv1a32Hex(input: string): string {
  return fnv1a32(input).toString(16).padStart(8, "0");
}
