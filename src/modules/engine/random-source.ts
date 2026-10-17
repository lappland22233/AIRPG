/**
 * 可测试随机源：确定性种子随机（mulberry32）。
 * 所有战斗/掉落等随机判定必须经此接口，并记录种子与每次判定结果，保证可复现。
 */

import type { RandomSource } from "@/types";

export interface RandomRecord {
  purpose: string;
  value: number;
  stateBefore: number;
}

export class SeedableRandom implements RandomSource {
  private state: number;
  readonly seed: number;
  /** 判定记录（调试/测试可复现） */
  readonly records: RandomRecord[] = [];

  constructor(seed: number) {
    this.seed = seed >>> 0;
    this.state = this.seed;
  }

  next(): number {
    const stateBefore = this.state;
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const value = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    this.records.push({ purpose: "next", value, stateBefore });
    return value;
  }

  int(min: number, max: number): number {
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (hi < lo) return lo;
    const span = hi - lo + 1;
    return lo + Math.floor(this.next() * span);
  }

  chance(p: number): boolean {
    return this.next() < p;
  }

  snapshot(): number {
    return this.state;
  }

  /** 从种子恢复（用于回放） */
  static fromSeed(seed: number): SeedableRandom {
    return new SeedableRandom(seed);
  }
}

/** 记录型随机源：包装一个 RandomSource，附带用途标签 */
export class RecordingRandom implements RandomSource {
  constructor(
    private readonly inner: RandomSource,
    private readonly log: RandomRecord[],
  ) {}

  next(): number {
    const value = this.inner.next();
    this.log.push({ purpose: "next", value, stateBefore: this.inner.snapshot() });
    return value;
  }

  int(min: number, max: number): number {
    const value = this.inner.int(min, max);
    this.log.push({ purpose: `int(${min},${max})`, value, stateBefore: this.inner.snapshot() });
    return value;
  }

  chance(p: number): boolean {
    const value = this.inner.chance(p);
    this.log.push({ purpose: `chance(${p})`, value: value ? 1 : 0, stateBefore: this.inner.snapshot() });
    return value;
  }

  snapshot(): number {
    return this.inner.snapshot();
  }
}
