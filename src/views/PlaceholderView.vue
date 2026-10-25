<script setup lang="ts">
import { computed } from "vue";
import { useRoute } from "vue-router";
import { Construction, ArrowLeft } from "@lucide/vue";

const route = useRoute();
const title = computed(() => (route.meta.title as string) ?? "页面");
const phase = computed(() => (route.meta.phase as number) ?? null);
</script>

<template>
  <div class="placeholder">
    <div class="panel placeholder-card">
      <Construction :size="44" class="placeholder-icon" />
      <h1>{{ title }}</h1>
      <p v-if="phase" class="phase-note">该功能计划在<strong>阶段 {{ phase }}</strong> 实现，当前版本尚未开放。</p>
      <p v-else class="phase-note">页面不存在或已被移动。</p>
      <p class="hint">
        Worldloom Engine 采用分阶段开发，未实现的功能会明确标注，而不是放置无功能的占位按钮。
        进度见 <code>docs/implementation-plan.md</code>。
      </p>
      <RouterLink to="/" class="btn btn-primary"><ArrowLeft :size="16" /> 返回首页</RouterLink>
    </div>
  </div>
</template>

<style scoped>
.placeholder {
  display: grid;
  place-items: center;
  min-height: 60vh;
  padding: var(--space-5);
}

.placeholder-card {
  max-width: 520px;
  padding: var(--space-8);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-4);
  text-align: center;
}

.placeholder-icon {
  color: var(--accent);
}

.placeholder-card h1 {
  font-size: var(--text-2xl);
}

.phase-note {
  color: var(--text-secondary);
  margin: 0;
}

.phase-note strong {
  color: var(--accent);
}

.hint code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent);
}
</style>
