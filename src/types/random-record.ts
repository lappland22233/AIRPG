/**
 * 随机判定记录类型（供 types/plugin.ts 引用，避免循环依赖）。
 */

export interface RandomRecord {
  purpose: string;
  value: number;
  stateBefore: number;
}
