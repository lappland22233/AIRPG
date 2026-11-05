/**
 * 存储层 → 界面层的单向通知（P2-15 分层收口）。
 *
 * `src/modules/*` 不允许 import `@/app/*`（toast / Pinia store 都在应用层），
 * 因此存储层用 window 事件把「该刷新用量了」「配额告警」抛出去，由 AppShell 桥接。
 */

export const LOCAL_STORAGE_UPDATED_EVENT = "worldloom:local-storage-updated";

/** 存储告警事件（配额不足 / 持久化被拒等，需要用户看见） */
export const STORAGE_WARNING_EVENT = "worldloom:storage-warning";

export interface StorageWarningDetail {
  message: string;
  /** 告警来源，便于界面层去重与定位 */
  source?: string;
  /** 是否由配额不足触发（界面层可据此提示清理入口） */
  quota?: boolean;
}

export function notifyLocalStorageUpdated(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(LOCAL_STORAGE_UPDATED_EVENT));
}

/** 抛出一条用户可见的存储告警（AppShell 转成 toast） */
export function notifyStorageWarning(message: string, detail: Omit<StorageWarningDetail, "message"> = {}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<StorageWarningDetail>(STORAGE_WARNING_EVENT, { detail: { message, ...detail } }),
  );
}
