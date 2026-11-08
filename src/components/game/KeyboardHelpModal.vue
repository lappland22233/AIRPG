<script setup lang="ts">
import { ref, toRef } from "vue";
import { X, Keyboard } from "@lucide/vue";
import { useFocusTrap } from "@/app/composables/useFocusTrap";

const props = defineProps<{
  visible: boolean;
}>();

const emit = defineEmits<{
  (e: "close"): void;
}>();

const modalCardRef = ref<HTMLElement | null>(null);
useFocusTrap(modalCardRef, toRef(props, "visible"), {
  onEscape: () => emit("close"),
});
</script>

<template>
  <div v-if="visible" class="modal-overlay" role="dialog" aria-modal="true" aria-label="快捷键帮助" @click.self="emit('close')">
    <div ref="modalCardRef" class="modal-card panel">
      <header class="modal-header">
        <h3><Keyboard :size="16" /> 全局键盘快捷键指南</h3>
        <button class="btn btn-ghost btn-sm" aria-label="关闭指南" @click="emit('close')">
          <X :size="14" />
        </button>
      </header>

      <div class="shortcut-list">
        <div class="shortcut-item">
          <kbd class="key-badge">1</kbd> ~ <kbd class="key-badge">9</kbd>
          <span class="desc">快速选择并执行推荐行动或 AI 对话建议选项</span>
        </div>
        <div class="shortcut-item">
          <kbd class="key-badge">Ctrl</kbd> + <kbd class="key-badge">Enter</kbd>
          <span class="desc">在自由行动文本框中快速提交指令</span>
        </div>
        <div class="shortcut-item">
          <kbd class="key-badge">Esc</kbd>
          <span class="desc">关闭当前弹出的面板、小场景或快捷键指南</span>
        </div>
        <div class="shortcut-item">
          <kbd class="key-badge">?</kbd>
          <span class="desc">打开 / 关闭本快捷键帮助面板</span>
        </div>
      </div>

      <footer class="modal-footer">
        <button class="btn btn-primary btn-sm" @click="emit('close')">我知道了</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.modal-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  backdrop-filter: blur(2px);
}
.modal-card {
  width: min(90vw, 480px);
  padding: var(--space-4);
  background: var(--color-bg-elevated);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.modal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  border-bottom: 1px solid var(--color-border);
  padding-bottom: var(--space-2);
}
.modal-header h3 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  font-size: var(--font-size-md);
}
.shortcut-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-2) 0;
}
.shortcut-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.key-badge {
  display: inline-block;
  padding: 2px 6px;
  background: var(--color-bg-base);
  border: 1px solid var(--color-border);
  border-bottom-width: 2px;
  border-radius: var(--radius-sm);
  font-family: monospace;
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-primary);
}
.desc {
  font-size: var(--font-size-sm);
  color: var(--color-text-base);
}
.modal-footer {
  display: flex;
  justify-content: flex-end;
  border-top: 1px solid var(--color-border);
  padding-top: var(--space-2);
}
</style>

