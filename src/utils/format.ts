/**
 * 展示用格式化（共享工具层）：此前 SaveView / HomeView 各有一份逐字相同的实现（P3 重复实现合并）。
 */

/** `YYYY-MM-DD HH:mm`（本地时区） */
export function formatDateTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 分钟数 → `X 天 Y 小时 Z 分`（世界时间展示，省略为 0 的高位单位） */
export function formatWorldMinutes(minutes: number): string {
  const total = Math.max(0, Math.floor(minutes));
  const days = Math.floor(total / (24 * 60));
  const hours = Math.floor((total % (24 * 60)) / 60);
  const mins = total % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${mins} 分`;
  return `${mins} 分`;
}
