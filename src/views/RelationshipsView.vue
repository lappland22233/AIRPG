<script setup lang="ts">
import { computed, onMounted } from "vue";
import { useRoute } from "vue-router";
import { Users, Flag } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";

const route = useRoute();
const game = useGameStore();
const worldId = computed(() => route.params.worldId as string);

onMounted(() => game.ensureGame(worldId.value, routeTimeline(route, worldId.value)));

const relationships = computed(() =>
  Object.entries(game.player?.relationships ?? {}).map(([targetId, rel]) => ({
    targetId,
    name: game.characters.find((c) => c.id === targetId)?.name ?? targetId,
    dimensions: rel.dimensions,
  })),
);

const factions = computed(() =>
  Object.entries(game.player?.factionReputations ?? {}).map(([id, value]) => ({
    id,
    value,
    name: game.world?.factions.find((f) => f.id === id)?.name ?? id,
  })),
);
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><Users :size="22" /> 人物关系</h1>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <section class="panel">
        <h2><Users :size="16" /> 关系（{{ relationships.length }}）</h2>
        <table v-if="relationships.length > 0" class="rel-table">
          <thead><tr><th>对象</th><th>信任</th><th>敌意</th><th>尊重</th><th>好感</th></tr></thead>
          <tbody>
            <tr v-for="rel in relationships" :key="rel.targetId">
              <td>{{ rel.name }}</td>
              <td>{{ rel.dimensions.trust }}</td>
              <td>{{ rel.dimensions.hostility }}</td>
              <td>{{ rel.dimensions.respect }}</td>
              <td>{{ rel.dimensions.affection }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="hint">尚无关系记录。</p>
      </section>

      <section class="panel">
        <h2><Flag :size="16" /> 阵营声望</h2>
        <ul class="plain-list">
          <li v-for="f in factions" :key="f.id">{{ f.name }}：{{ f.value }}</li>
          <li v-if="factions.length === 0" class="hint">无阵营声望记录</li>
        </ul>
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

.rel-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.rel-table th,
.rel-table td {
  text-align: left;
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.plain-list {
  margin: 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
</style>
