<script setup lang="ts">
export interface Toast {
  id: number;
  kind: "success" | "error" | "warning" | "info";
  message: string;
}

defineProps<{ toast: Toast | null }>();
const emit = defineEmits<{ (e: "dismiss"): void }>();
</script>

<template>
  <div
    v-if="toast"
    class="toast"
    :class="`toast-${toast.kind}`"
    role="status"
    @click="emit('dismiss')"
  >
    {{ toast.message }}
  </div>
</template>

<style scoped>
.toast {
  position: fixed;
  bottom: calc(var(--statusbar-h) + var(--space-4));
  left: 50%;
  transform: translateX(-50%);
  z-index: var(--z-toast);
  max-width: min(92vw, 520px);
  padding: var(--space-3) var(--space-5);
  font-size: var(--text-sm);
  font-weight: 600;
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-pop);
  cursor: pointer;
  animation: fade-in var(--transition-base) ease both;
}

.toast-success {
  color: var(--success);
  background: var(--bg-overlay);
  border: 1px solid rgba(87, 190, 138, 0.4);
}

.toast-error {
  color: var(--danger);
  background: var(--bg-overlay);
  border: 1px solid rgba(229, 100, 94, 0.4);
}

.toast-warning {
  color: var(--warning);
  background: var(--bg-overlay);
  border: 1px solid rgba(229, 180, 92, 0.4);
}

.toast-info {
  color: var(--info);
  background: var(--bg-overlay);
  border: 1px solid rgba(124, 156, 255, 0.4);
}

@media (max-width: 860px) {
  .toast {
    bottom: calc(var(--tabbar-h) + var(--space-4));
  }
}
</style>
