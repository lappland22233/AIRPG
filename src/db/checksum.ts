/**
 * 校验摘要：Web Crypto SHA-256（无 `crypto.subtle` 时降级 FNV-1a 64 位风格），
 * 用于快照与导出文件完整性验证。
 *
 * 阶段一 P1-5：摘要携带算法标识。修前只有裸字符串，降级环境写出的 FNV 摘要
 * 换到有 `crypto.subtle` 的环境就会被判为「文件被篡改」。现在：
 * - `checksumTaggedOf` / `digestText` 返回 `{ alg, value }`（导出文件用）；
 * - `checksumOf` 仍返回裸值（快照与引擎侧的严格 `===` 比较点沿用）；
 * - `normalizeChecksum` 把旧的裸字符串按内容形态推断为带标识的摘要；
 * - `compareChecksums` 区分「值不匹配」（真损坏）与「算法不同」（不可比对）。
 *
 * 序列化实现统一走 `@/utils/stable-stringify`（不再本地重复实现）。
 */

import { fnv1a32Hex } from "@/utils/hash";
import { stableStringify } from "@/utils/stable-stringify";
import type { Checksum, ChecksumAlgorithm, StoredChecksum } from "@/types/save";

export type { Checksum, ChecksumAlgorithm, StoredChecksum };
export { stableStringify };

/** 旧版 FNV 降级摘要的后缀标记（`xxxxxxxxxxxxxxxx-fnv1a`） */
const LEGACY_FNV_SUFFIX = "-fnv1a";
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const FNV64_HEX = /^[0-9a-f]{16}$/i;

/**
 * FNV-1a 64 位风格摘要（16 位十六进制）：由 `@/utils/hash` 的唯一 32 位实现组合而来。
 *
 * 修前这里自己写了一份循环，且第二段 `h2` 根本不是 FNV（只是位置加权和），
 * 与 `utils/hash` 的 `fnv1a32` 结果互不相认。非加密强度，仅检测意外损坏。
 */
export function fnv1a64Hex(text: string): string {
  return `${fnv1a32Hex(text)}${fnv1a32Hex(`${text.length}:${text}`)}`;
}

/** 计算文本摘要并标注算法 */
export async function digestText(text: string): Promise<Checksum> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const bytes = new TextEncoder().encode(text);
    const digest = await subtle.digest("SHA-256", bytes);
    return {
      alg: "sha256",
      value: Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join(""),
    };
  }
  return { alg: "fnv64", value: `${fnv1a64Hex(text)}${LEGACY_FNV_SUFFIX}` };
}

/**
 * 摘要裸值（SHA-256 十六进制；无 `crypto.subtle` 时为 FNV 降级值）。
 * 保留裸字符串签名：引擎侧 `proposal-verifier.hash8` 与快照比较都依赖它。
 */
export async function sha256Hex(text: string): Promise<string> {
  return (await digestText(text)).value;
}

/** 对象稳定序列化后取摘要（裸值） */
export async function checksumOf(value: unknown): Promise<string> {
  return sha256Hex(stableStringify(value));
}

/** 对象稳定序列化后取摘要（带算法标识；导出文件 checksum 用） */
export async function checksumTaggedOf(value: unknown): Promise<Checksum> {
  return digestText(stableStringify(value));
}

/** 按内容形态推断旧裸字符串摘要的算法（无法判定时按 sha256 处理） */
export function inferChecksumAlgorithm(value: string): ChecksumAlgorithm {
  if (value.endsWith(LEGACY_FNV_SUFFIX)) return "fnv64";
  if (SHA256_HEX.test(value)) return "sha256";
  if (FNV64_HEX.test(value)) return "fnv64";
  return "sha256";
}

export function isChecksumObject(value: unknown): value is Checksum {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as Checksum).value === "string" &&
    ((value as Checksum).alg === "sha256" || (value as Checksum).alg === "fnv64")
  );
}

/** 归档摘要（可能是对象或旧裸字符串）是否为可用的摘要 */
export function isStoredChecksum(value: unknown): value is StoredChecksum {
  return typeof value === "string" || isChecksumObject(value);
}

/** 把归档摘要归一化为 `{ alg, value }`；无效输入返回 `undefined` */
export function normalizeChecksum(stored: unknown): Checksum | undefined {
  if (typeof stored === "string") {
    if (stored.length === 0) return undefined;
    return { alg: inferChecksumAlgorithm(stored), value: stored };
  }
  return isChecksumObject(stored) ? { alg: stored.alg, value: stored.value } : undefined;
}

/** 摘要裸值（用于展示/日志） */
export function checksumValueOf(stored: unknown): string | undefined {
  return normalizeChecksum(stored)?.value;
}

/** 摘要算法（用于展示/日志） */
export function checksumAlgorithmOf(stored: unknown): ChecksumAlgorithm | undefined {
  return normalizeChecksum(stored)?.alg;
}

export interface ChecksumComparison {
  /** 两侧算法相同且值相同 */
  matches: boolean;
  /** 算法不同：无法比对，应降级为 warning 而非「文件被篡改」 */
  algorithmMismatch: boolean;
  /** 实际（本地重算）算法 */
  actualAlgorithm?: ChecksumAlgorithm;
  /** 归档（文件里写的）算法 */
  storedAlgorithm?: ChecksumAlgorithm;
}

/**
 * 比对本地重算摘要与归档摘要。
 * `algorithmMismatch === true` 时 `matches` 恒为 false，但含义是「不可比对」，
 * 调用方应给出 warning 并继续（其余结构校验仍然生效）。
 */
export function compareChecksums(actual: unknown, stored: unknown): ChecksumComparison {
  const left = normalizeChecksum(actual);
  const right = normalizeChecksum(stored);
  if (!left || !right) {
    return { matches: false, algorithmMismatch: false, actualAlgorithm: left?.alg, storedAlgorithm: right?.alg };
  }
  if (left.alg !== right.alg) {
    return { matches: false, algorithmMismatch: true, actualAlgorithm: left.alg, storedAlgorithm: right.alg };
  }
  return { matches: left.value === right.value, algorithmMismatch: false, actualAlgorithm: left.alg, storedAlgorithm: right.alg };
}

/**
 * 快照摘要是否可信（阶段一 P1-5）：
 * 算法不同时返回 `false` 但**不应**据此判定快照损坏——调用方需区分「不可验证」与「已损坏」，
 * 否则一次跨环境加载就会让修复流程删掉本来完好的快照。
 */
export interface SnapshotChecksumVerdict {
  /** 摘要值一致 */
  valid: boolean;
  /** 因算法不同而无法比对 */
  unverifiable: boolean;
}

export function verifySnapshotChecksum(actualValue: string, storedValue: string, storedAlg?: ChecksumAlgorithm): SnapshotChecksumVerdict {
  const expected = storedAlg ?? inferChecksumAlgorithm(storedValue);
  const actual = inferChecksumAlgorithm(actualValue);
  if (expected !== actual) return { valid: false, unverifiable: true };
  return { valid: actualValue === storedValue, unverifiable: false };
}
