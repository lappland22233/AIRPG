<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { ScrollText, ListOrdered } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import { loadTimelineEvents } from "@/modules/save/save-query";
import type { GameEvent } from "@/types";

const route = useRoute();
const game = useGameStore();
const worldId = computed(() => route.params.worldId as string);
const events = ref<GameEvent[]>([]);
const tab = ref<"narrative" | "events">("narrative");

async function loadEvents(): Promise<void> {
  await game.ensureGame(worldId.value, routeTimeline(route, worldId.value));
  if (game.timelineId) {
    events.value = (await loadTimelineEvents(game.timelineId)).sort((a, b) => b.seq - a.seq);
  }
}

onMounted(loadEvents);
watch(worldId, loadEvents);
watch(() => game.revision, () => {
  if (game.timelineId) void loadTimelineEvents(game.timelineId).then((e) => (events.value = e.sort((a, b) => b.seq - a.seq)));
});
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><ScrollText :size="22" /> 日志</h1>
      <div class="tabs">
        <button class="btn btn-sm" :class="{ 'btn-primary': tab === 'narrative' }" @click="tab = 'narrative'">叙事流</button>
        <button class="btn btn-sm" :class="{ 'btn-primary': tab === 'events' }" @click="tab = 'events'"><ListOrdered :size="13" /> 事件（{{ events.length }}）</button>
      </div>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <section v-if="tab === 'narrative'" class="panel">
        <article v-for="entry in game.entries" :key="entry.id" class="entry">
          <p v-if="entry.sceneTitle" class="scene-title">{{ entry.sceneTitle }}</p>
          <p class="narration">{{ entry.narration }}</p>
        </article>
        <p v-if="game.entries.length === 0" class="hint">暂无叙事记录。</p>
      </section>

      <section v-else class="panel">
        <table class="event-table">
          <thead><tr><th>seq</th><th>类型</th><th>重要度</th><th>世界时间</th></tr></thead>
          <tbody>
            <tr v-for="event in events" :key="event.id">
              <td>{{ event.seq }}</td>
              <td><code>{{ event.type }}</code></td>
              <td><span class="chip">{{ event.importance }}</span></td>
              <td>{{ event.occurredAt }}</td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
  </div>
</template>

<style scoped>
.sub-view {
  max-width: 900px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.page-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-4);
  flex-wrap: wrap;
}

.page-header h1 {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--text-2xl);
}

.tabs {
  display: flex;
  gap: var(--space-2);
}

.panel {
  padding: var(--space-5);
}

.entry {
  padding: var(--space-3) 0;
  border-bottom: 1px solid var(--border-subtle);
}

.scene-title {
  font-size: var(--text-xs);
  color: var(--accent);
  margin: 0 0 var(--space-1);
}

.narration {
  margin: 0;
}

.event-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.event-table th,
.event-table td {
  text-align: left;
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

code {
  font-family: var(--font-mono);
  color: var(--accent);
}
</style>
