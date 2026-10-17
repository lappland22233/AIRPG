/**
 * 全局轻量 Toast（模块级单例，供各视图共享）。
 */

import { ref } from "vue";

export interface ToastState {
  id: number;
  kind: "success" | "error" | "warning" | "info";
  message: string;
}

const toast = ref<ToastState | null>(null);
let timer: ReturnType<typeof setTimeout> | undefined;

export function useToast() {
  function show(message: string, kind: ToastState["kind"] = "info"): void {
    toast.value = { id: Date.now(), kind, message };
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      toast.value = null;
    }, 4500);
  }

  function showError(message: string): void {
    show(message, "error");
  }

  function showSuccess(message: string): void {
    show(message, "success");
  }

  function dismiss(): void {
    toast.value = null;
    if (timer) clearTimeout(timer);
  }

  return { toast, show, showError, showSuccess, dismiss };
}
