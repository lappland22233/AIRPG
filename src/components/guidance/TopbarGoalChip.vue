<script setup lang="ts">
import { computed } from "vue";
import { Target } from "@lucide/vue";
import type { GuidanceGoal } from "@/types/guidance";

const props = defineProps<{
  goal: GuidanceGoal | null;
  worldId: string;
}>();

const text = computed(() => props.goal?.summary ?? "暂无目标");
const isEnding = computed(() => props.goal?.kind === "ending");
</script>

<template>
  <RouterLink
    v-if="worldId"
    :to="`/game/${worldId}`"
    class="goal-chip"
    :class="{ 'goal-chip-ending': isEnding }"
    :title="goal?.detail ?? text"
  >
    <Target :size="13" />
    <span class="goal-chip-text">{{ text }}</span>
  </RouterLink>
</template>

<style scoped>
.goal-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  max-width: 220px;
  padding: var(--space-1) var(--space-2);
  border: 1px solid var(--border-accent);
  border-radius: var(--radius-full);
  background: var(--accent-dim);
  color: var(--accent);
  font-size: var(--text-xs);
  text-decoration: none;
  transition: background var(--transition-fast);
}

.goal-chip:hover {
  background: var(--bg-overlay);
  text-decoration: none;
}

.goal-chip-ending {
  border-color: rgba(229, 180, 92, 0.35);
  background: var(--warning-dim);
  color: var(--warning);
}

.goal-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
