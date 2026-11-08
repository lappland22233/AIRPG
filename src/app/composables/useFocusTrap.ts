import { watch, onBeforeUnmount, getCurrentInstance, type Ref } from "vue";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isElementVisible(el: HTMLElement): boolean {
  if (typeof (el as any).checkVisibility === "function") {
    return (el as any).checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  }
  return el.getClientRects().length > 0;
}

/**
 * 模态框/弹出层焦点捕获（Focus Trap）。
 * 激活时将 Tab 键焦点循环锁定在容器元素内，关闭后恢复原有焦点。
 */
export function useFocusTrap(
  containerRef: Ref<HTMLElement | null>,
  activeRef: Ref<boolean>,
  options: { onEscape?: () => void } = {},
): void {
  let previousActiveElement: HTMLElement | null = null;

  function handleKeyDown(event: KeyboardEvent): void {
    if (!activeRef.value || !containerRef.value) return;

    if (event.key === "Escape" && options.onEscape) {
      event.preventDefault();
      options.onEscape();
      return;
    }

    if (event.key !== "Tab") return;

    const focusables = Array.from(
      containerRef.value.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
    ).filter(isElementVisible); // 兼容 position: fixed 模态容器的可见性判定

    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }

    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    if (event.shiftKey) {
      if (document.activeElement === first || !containerRef.value.contains(document.activeElement)) {
        event.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last || !containerRef.value.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  watch(
    activeRef,
    (isActive) => {
      if (isActive) {
        previousActiveElement = document.activeElement as HTMLElement | null;
        window.addEventListener("keydown", handleKeyDown);
        // 下一刻将焦点移入模态框内部第一个可用元素
        setTimeout(() => {
          if (containerRef.value) {
            const first = containerRef.value.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
            first?.focus();
          }
        }, 0);
      } else {
        window.removeEventListener("keydown", handleKeyDown);
        if (previousActiveElement && typeof previousActiveElement.focus === "function") {
          previousActiveElement.focus();
        }
        previousActiveElement = null;
      }
    },
    { immediate: true },
  );

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      window.removeEventListener("keydown", handleKeyDown);
      if (previousActiveElement && typeof previousActiveElement.focus === "function") {
        previousActiveElement.focus();
      }
    });
  }
}
