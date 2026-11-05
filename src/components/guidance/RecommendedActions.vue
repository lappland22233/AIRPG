<script setup lang="ts">
import { ArrowRight, Sparkles, Target } from "@lucide/vue";
import type { RecommendedAction } from "@/types/guidance";

defineProps<{
  items: RecommendedAction[];
  busy: boolean;
}>();

const emit = defineEmits<{
  (e: "run", payload: { actionType: string; parameters: Record<string, unknown>; targetIds: string[] }): void;
  (
    e: "run-step",
    payload: { index: number; actionType: string; parameters: Record<string, unknown>; targetIds: string[] },
  ): void;
}>();

function fire(item: RecommendedAction): void {
  emit("run", { actionType: item.actionType, parameters: item.parameters, targetIds: item.targetIds });
}

function fireStep(item: RecommendedAction, index: number): void {
  const step = item.steps[index];
  emit("run-step", { index, actionType: step.actionType, parameters: step.parameters, targetIds: step.targetIds });
}
</script>

<template>
  <section class="recs">
    <ul class="rec-list">
      <li v-for="(item, idx) in items" :key="item.id" class="rec">
        <div class="rec-main">
          <button
            class="btn btn-primary btn-sm"
            :disabled="busy"
            :title="item.reason"
            :aria-keyshortcuts="idx < 9 ? String(idx + 1) : undefined"
            @click="fire(item)"
          >
            <kbd v-if="idx < 9" class="key-badge-inline">{{ idx + 1 }}</kbd>
            <Sparkles v-if="item.source === 'ai'" :size="13" />
            <Target v-else :size="13" />
            {{ item.label }}
          </button>
          <span class="hint reason">{{ item.reason }}</span>
        </div>

        <div v-if="item.steps.length > 0" class="steps">
          <button
            v-for="(step, i) in item.steps"
            :key="i"
            class="step"
            :class="{ 'step-done': step.done }"
            :disabled="busy || step.done"
            :title="step.label"
            @click="fireStep(item, i)"
          >
            {{ i + 1 }}. {{ step.label }}
          </button>
        </div>
      </li>
      <li v-if="items.length === 0" class="hint">暂无推荐行动</li>
    </ul>
  </section>
</template>

<style scoped>
.rec-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.rec {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.rec-main {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.rec-main .btn {
  flex: 0 0 auto;
}

.reason {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.steps {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  padding-left: var(--space-1);
}

.step {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px var(--space-2);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-full);
  background: var(--bg-inset);
  color: var(--text-secondary);
  font-size: var(--text-xs);
  cursor: pointer;
  transition: color var(--transition-fast), border-color var(--transition-fast);
}

.step:hover:not(:disabled) {
  color: var(--accent);
  border-color: var(--border-accent);
}

.step:disabled {
  cursor: default;
  opacity: 0.65;
}

.step-done {
  color: var(--text-muted);
  text-decoration: line-through;
}

.key-badge-inline {
  display: inline-block;
  padding: 0 4px;
  margin-right: 4px;
  background: rgba(255, 255, 255, 0.2);
  border-radius: 3px;
  font-size: 11px;
  font-family: monospace;
  font-weight: bold;
}
</style>
