<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute } from "vue-router";
import { Wand2 } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import GodModePanel from "@/components/game/GodModePanel.vue";

const route = useRoute();
const game = useGameStore();
const worldId = computed(() => route.params.worldId as string);

watch([worldId, () => route.query.timeline], ([id]) => {
  if (id) void game.ensureGame(id, routeTimeline(route, id));
}, { immediate: true });
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><Wand2 :size="22" /> God 模式（导演模式）</h1>
      <p class="hint">主导世界设定与角色命运。在此直接撰写世界级剧情提示词、增删地点/人物/物品、改写角色数值与任务进度。</p>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <section class="panel god-view-panel">
        <GodModePanel />
      </section>
    </template>
  </div>
</template>

<style scoped>
.sub-view {
  max-width: 820px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.page-header h1 {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--text-2xl);
  margin-bottom: var(--space-2);
}

.god-view-panel {
  padding: var(--space-5);
}
</style>

