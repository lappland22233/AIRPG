/**
 * 数值安全工具：防止 NaN / Infinity 污染权威状态。
 *
 * 引擎中所有 `Number(payload.xxx)` 直写状态的路径都应经过 safeNum 守卫，
 * 确保非有限数不会进入角色 HP、关系维度、经验等不可逆字段。
 */

/**
 * 判断值是否为有限数（排除 NaN、Infinity、-Infinity、非 number 类型）。
 */
export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * 将任意值安全转为有限数。
 * - 若 value 本身是有限数，直接返回；
 * - 否则尝试 Number(value)，若结果有限则返回；
 * - 若仍非有限数，返回 fallback（未提供则返回 undefined）。
 *
 * @param value - 待转换的原始值
 * @param fallback - 非有限数时的回退值（可选）
 */
export function safeNum(value: unknown, fallback?: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const converted = Number(value);
  if (Number.isFinite(converted)) return converted;
  return fallback;
}

/**
 * safeNum 的必返版本：非有限数时一定返回 fallback（类型签名更窄，方便不需要 undefined 的场景）。
 */
export function safeNumOr(value: unknown, fallback: number): number {
  const result = safeNum(value, fallback);
  return result !== undefined ? result : fallback;
}
