/**
 * 沉浸式全局键盘快捷键 Composable
 * 提供无障碍键盘导航：数字键快捷选择、Esc 关闭弹窗、Ctrl+Enter 提交行动等。
 */

import { onMounted, onUnmounted, ref } from "vue";

export interface GameShortcutHandlers {
  enabled?: () => boolean;
  onNumberKey?: (index: number) => void;
  onEscape?: () => void;
  onSubmit?: () => void;
  onHelp?: () => void;
}

export function useGameShortcuts(handlers: GameShortcutHandlers) {
  const showHelp = ref(false);

  function handleKeyDown(event: KeyboardEvent): void {
    if (handlers.enabled?.() === false) return;
    // 如果焦点在输入框或文本域内，不拦截纯数字键
    const target = event.target as HTMLElement | null;
    const isInput = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);

    // Ctrl + Enter: 始终允许在输入框中快捷提交
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      handlers.onSubmit?.();
      return;
    }

    // Escape: 关闭弹窗或取消当前焦点
    if (event.key === "Escape") {
      if (showHelp.value) {
        showHelp.value = false;
        event.preventDefault();
        return;
      }
      handlers.onEscape?.();
      return;
    }

    // 问号 ?: 切换快捷键指南（非输入框状态）
    if (!isInput && event.key === "?") {
      event.preventDefault();
      showHelp.value = !showHelp.value;
      handlers.onHelp?.();
      return;
    }

    // 纯数字键 1-9: 快捷触发推荐/AI建议行动（非输入框状态）
    if (!isInput && !event.ctrlKey && !event.altKey && !event.metaKey) {
      const num = parseInt(event.key, 10);
      if (num >= 1 && num <= 9) {
        event.preventDefault();
        handlers.onNumberKey?.(num - 1);
      }
    }
  }

  onMounted(() => {
    window.addEventListener("keydown", handleKeyDown);
  });

  onUnmounted(() => {
    window.removeEventListener("keydown", handleKeyDown);
  });

  return {
    showHelp,
  };
}

