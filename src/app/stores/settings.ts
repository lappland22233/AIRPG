import { defineStore } from "pinia";
import { ref, watch } from "vue";

export type ThemeName = "dark" | "light";

const STORAGE_KEY = "worldloom:theme";

function readStoredTheme(): ThemeName {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    /* localStorage 不可用时忽略 */
  }
  return "dark";
}

export const useSettingsStore = defineStore("settings", () => {
  const theme = ref<ThemeName>(readStoredTheme());

  function applyTheme(): void {
    document.documentElement.dataset.theme = theme.value;
  }

  function setTheme(next: ThemeName): void {
    theme.value = next;
    applyTheme();
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* 忽略写入失败 */
    }
  }

  function toggleTheme(): void {
    setTheme(theme.value === "dark" ? "light" : "dark");
  }

  watch(theme, applyTheme);

  return { theme, applyTheme, setTheme, toggleTheme };
});
