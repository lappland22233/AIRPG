<script setup lang="ts">
import { computed, ref, watch } from "vue";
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

// 分页与窗口化显示，避免上千条历史/事件卡顿 DOM
const PAGE_SIZE = 50;
const narrativeLimit = ref(PAGE_SIZE);
const eventsLimit = ref(PAGE_SIZE);

const displayedEntries = computed(() => game.entries.slice().reverse().slice(0, narrativeLimit.value));
const displayedEvents = computed(() => events.value.slice(0, eventsLimit.value));

const timelineId = computed(() => worldId.value ? routeTimeline(route, worldId.value) : undefined);

watch([worldId, timelineId], ([id, timeline]) => {
  events.value = [];
  narrativeLimit.value = PAGE_SIZE;
  eventsLimit.value = PAGE_SIZE;
  if (id && timeline) void game.ensureGame(id, timeline);
}, { immediate: true });

watch([timelineId, () => game.timelineId, () => game.lastEventSeq], async ([timeline], _previous, onCleanup) => {
  if (!timeline || game.timelineId !== timeline) return;
  let current = true;
  onCleanup(() => { current = false; });
  const loaded = await loadTimelineEvents(timeline);
  if (current && game.timelineId === timeline) events.value = loaded.sort((a, b) => b.seq - a.seq);
}, { immediate: true });
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><ScrollText :size="22" /> 日志</h1>
      <div class="tabs" role="tablist" aria-label="日志类型切换">
        <button
          class="btn btn-sm"
          role="tab"
          :aria-selected="tab === 'narrative'"
          :class="{ 'btn-primary': tab === 'narrative' }"
          @click="tab = 'narrative'"
        >
          叙事流
        </button>
        <button
          class="btn btn-sm"
          role="tab"
          :aria-selected="tab === 'events'"
          :class="{ 'btn-primary': tab === 'events' }"
          @click="tab = 'events'"
        >
          <ListOrdered :size="13" /> 事件（{{ events.length }}）
        </button>
      </div>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status" aria-live="polite">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <section v-if="tab === 'narrative'" class="panel" role="region" aria-label="历史叙事流">
        <article v-for="entry in displayedEntries" :key="entry.id" class="entry">
          <p v-if="entry.sceneTitle" class="scene-title">{{ entry.sceneTitle }}</p>
          <p class="narration">{{ entry.narration }}</p>
        </article>
        <div v-if="game.entries.length > narrativeLimit" class="pagination-bar" role="navigation" aria-label="叙事记录分页">
          <button class="btn btn-sm btn-ghost" @click="narrativeLimit += PAGE_SIZE">
            加载更早 50 条记录（已显示 {{ displayedEntries.length }}/{{ game.entries.length }}）
          </button>
          <button class="btn btn-sm btn-ghost" @click="narrativeLimit = game.entries.length">显示全部</button>
        </div>
        <p v-if="game.entries.length === 0" class="hint">暂无叙事记录。</p>
      </section>

      <section v-else class="panel" role="region" aria-label="底层事件流水">
        <table class="event-table" aria-label="游戏底层事件流水记录">
          <thead>
            <tr>
              <th scope="col">seq</th>
              <th scope="col">类型</th>
              <th scope="col">重要度</th>
              <th scope="col">世界时间</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="event in displayedEvents" :key="event.id">
              <td>{{ event.seq }}</td>
              <td><code>{{ event.type }}</code></td>
              <td><span class="chip">{{ event.importance }}</span></td>
              <td>{{ event.occurredAt }}</td>
            </tr>
          </tbody>
        </table>
        <div v-if="events.length > eventsLimit" class="pagination-bar" role="navigation" aria-label="事件流水分页">
          <button class="btn btn-sm btn-ghost" @click="eventsLimit += PAGE_SIZE">
            加载更早 50 条事件（已显示 {{ displayedEvents.length }}/{{ events.length }}）
          </button>
          <button class="btn btn-sm btn-ghost" @click="eventsLimit = events.length">显示全部</button>
        </div>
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

.pagination-bar {
  display: flex;
  justify-content: center;
  gap: var(--space-2);
  margin-top: var(--space-4);
  padding-top: var(--space-3);
  border-top: 1px dashed var(--border-subtle);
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
