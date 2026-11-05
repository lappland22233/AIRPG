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
    // 阶段五长局优化：保留最近 100 条随机判定记录供调试对账，避免长局数万次随机导致无界内存泄漏
    if (this.records.length > 100) {
      this.records.shift();
    }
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
