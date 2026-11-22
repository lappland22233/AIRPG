<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { Footprints, MapPin, Navigation } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import { useToast } from "@/app/composables/useToast";

const route = useRoute();
const router = useRouter();
const game = useGameStore();
const { showError } = useToast();
const worldId = computed(() => route.params.worldId as string);

watch([worldId, () => route.query.timeline], ([id]) => {
  if (id) void game.ensureGame(id, routeTimeline(route, id));
}, { immediate: true });

const dynamicIds = computed(() => new Set(game.dynamicLocationIds));

const isReachable = (id: string) => game.reachableLocations.some((l) => l.id === id);

async function moveTo(locId: string): Promise<void> {
  const runtime = game.getRuntime();
  const result = await game.submitAction("move", { toLocationId: locId });
  if (runtime !== game.getRuntime()) return;
  if (!result.ok) showError(result.error ?? "无法前往该地点");
  else await router.push({ name: "game", params: { worldId: worldId.value } });
}

const locationRows = computed(() =>
  (game.world?.locations ?? []).map((loc) => {
    const runtime = game.locations.find((l) => l.locationId === loc.id);
    return {
      loc,
      discovered: runtime?.discovered ?? loc.discoveredByDefault,
      visited: runtime?.visitedCount ?? 0,
      current: game.player?.locationId === loc.id,
      // AI 随剧情新增的地点（LOCATION_ADDED）单独标注，便于区分作者定义与运行时生长
      generated: dynamicIds.value.has(loc.id),
    };
  }),
);

const connections = computed(() => {
  const discovered = new Set(locationRows.value.filter((row) => row.discovered).map((row) => row.loc.id));
  return (game.world?.connections ?? []).filter((connection) => discovered.has(connection.fromId) && discovered.has(connection.toId));
});
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><MapPin :size="22" /> 世界地图</h1>
      <p class="hint">地点仅在发现后展示连接；未发现地点仍列出但标注未探索。</p>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status" aria-live="polite">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <section class="panel" role="region" aria-label="世界地点总览">
        <h2>地点（{{ locationRows.length }}）</h2>
        <ul class="location-list" aria-label="世界地点列表">
          <li
            v-for="row in locationRows"
            :key="row.loc.id"
            :class="{ current: row.current, undiscovered: !row.discovered }"
            :aria-current="row.current ? 'location' : undefined"
          >
            <span class="loc-name"><MapPin :size="13" aria-hidden="true" /> {{ row.loc.name }}</span>
            <span class="chip" v-if="row.current">当前</span>
            <span class="chip" :class="row.discovered ? 'chip-success' : 'chip-warning'">
              {{ row.discovered ? "已发现" : "未探索" }}
            </span>
            <span v-if="row.generated" class="chip chip-info" title="随剧情由 AI 生成的地点">AI 生成</span>
            <span class="hint">到访 {{ row.visited }} 次</span>
            <button
              v-if="!row.current && isReachable(row.loc.id)"
              class="btn btn-sm btn-primary"
              :disabled="game.submitting || game.inCombat"
              :aria-label="`前往地点 ${row.loc.name}`"
              @click="moveTo(row.loc.id)"
            >
              <Footprints :size="13" aria-hidden="true" /> 前往
            </button>
          </li>
        </ul>
      </section>

      <section class="panel" role="region" aria-label="地点连通网络">
        <h2><Navigation :size="16" aria-hidden="true" /> 连接（{{ connections.length }}）</h2>
        <table class="conn-table" aria-label="已探索地点连通路线表">
          <caption class="sr-only">已探索地点连通路线与耗时</caption>
          <thead>
            <tr>
              <th scope="col">从</th>
              <th scope="col">到</th>
              <th scope="col">耗时(分)</th>
              <th scope="col">双向</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in connections" :key="c.id">
              <td>{{ game.world?.locations.find((l) => l.id === c.fromId)?.name ?? c.fromId }}</td>
              <td>{{ game.world?.locations.find((l) => l.id === c.toId)?.name ?? c.toId }}</td>
              <td>{{ c.travelMinutes }}</td>
              <td>{{ c.bidirectional ? "是" : "否" }}</td>
            </tr>
          </tbody>
        </table>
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

.panel {
  padding: var(--space-5);
}

.panel h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.location-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.location-list li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
  font-size: var(--text-sm);
}

.location-list li.current {
  background: var(--accent-dim);
  border-radius: var(--radius-sm);
}

.location-list li.undiscovered {
  opacity: 0.65;
}

.loc-name {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-weight: 500;
  min-width: 120px;
}

.conn-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.conn-table th,
.conn-table td {
  text-align: left;
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}
</style>
