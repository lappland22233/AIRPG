<script setup lang="ts">
import { computed } from "vue";
import { ChevronLeft, ChevronRight, GraduationCap, X } from "@lucide/vue";
import type { TutorialHighlight, TutorialStep } from "@/types/world";

const props = defineProps<{
  step: TutorialStep | null;
  stepIndex: number;
  stepCount: number;
}>();

defineEmits<{
  (e: "next"): void;
  (e: "prev"): void;
  (e: "skip"): void;
}>();

const HIGHLIGHT_LABELS: Record<TutorialHighlight, string> = {
  "goal-card": "左栏「当前目标」卡",
  "suggested-actions": "右栏「推荐行动」",
  "action-panel": "右栏「行动」面板",
  stream: "中栏叙事流",
  "quest-link": "左栏「任务」入口",
  "topbar-goal": "顶栏目标提示",
  none: "",
};

const highlightLabel = computed(() =>
  props.step ? HIGHLIGHT_LABELS[props.step.highlight] ?? "" : "",
);
</script>

<template>
  <section v-if="step" class="tut">
    <header class="tut-head">
      <GraduationCap :size="15" />
      <span class="chip chip-accent">步骤 {{ stepIndex + 1 }}/{{ stepCount }}</span>
      <strong>{{ step.title }}</strong>
    </header>

    <p class="tut-text">{{ step.text }}</p>
    <p v-if="highlightLabel" class="tut-where hint">本步请看：{{ highlightLabel }}</p>
    <p v-if="step.nextHint" class="tut-hint hint">{{ step.nextHint }}</p>

    <footer class="tut-actions">
      <button class="btn btn-ghost btn-sm" :disabled="stepIndex === 0" @click="$emit('prev')">
        <ChevronLeft :size="13" /> 上一步
      </button>
      <button class="btn btn-sm" @click="$emit('next')">
        下一步 <ChevronRight :size="13" />
      </button>
      <button class="btn btn-ghost btn-sm" @click="$emit('skip')"><X :size="13" /> 跳过教程</button>
    </footer>
  </section>
</template>

<style scoped>
.tut {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border-accent);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  margin-bottom: var(--space-3);
}

.tut-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--accent);
  min-width: 0;
}

.tut-head strong {
  font-size: var(--text-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tut-text {
  margin: 0;
  font-size: var(--text-sm);
  line-height: var(--leading-relaxed);
  color: var(--text-primary);
}

.tut-where,
.tut-hint {
  margin: 0;
  font-size: var(--text-xs);
}

.tut-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
</style>
