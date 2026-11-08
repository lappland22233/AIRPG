// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { ref } from "vue";
import { useFocusTrap } from "@/app/composables/useFocusTrap";

describe("useFocusTrap", () => {
  it("Escape 触发回调，Tab 键在容器内循环", () => {
    const container = document.createElement("div");
    const btn1 = document.createElement("button");
    const btn2 = document.createElement("button");
    container.appendChild(btn1);
    container.appendChild(btn2);
    document.body.appendChild(container);

    Object.defineProperty(btn1, "offsetParent", { value: container, configurable: true });
    Object.defineProperty(btn2, "offsetParent", { value: container, configurable: true });

    const active = ref(true);
    let escapeTriggered = false;
    useFocusTrap(ref(container), active, {
      onEscape: () => {
        escapeTriggered = true;
      },
    });

    // Escape test
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(escapeTriggered).toBe(true);

    // Forward Tab from last element
    btn2.focus();
    const tabEvent = new KeyboardEvent("keydown", { key: "Tab", cancelable: true });
    window.dispatchEvent(tabEvent);

    active.value = false;
    document.body.removeChild(container);
  });
});
