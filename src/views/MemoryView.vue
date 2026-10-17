<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { Search, Brain, ShieldCheck, Filter, Info } from "@lucide/vue";
import { memoryService } from "@/modules/memory/memory-service";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { useWorldStore } from "@/app/stores/world";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { mainTimelineId } from "@/db/repositories/timelines-repository";
import type { MemoryRecord, RetrievalHit } from "@/types";

const worldStore = useWorldStore();
const keywordInput = ref("");
const entityFilter = ref("");
const loading = ref(false);
const loaded = ref(false);
const hits = ref<RetrievalHit[]>([]);
const excluded = ref<Array<{ memoryId: string; reason: string }>>([]);
const integrityProblems = ref<string[]>([]);

const allMemories = ref<MemoryRecord[]>([]);
const indexSize = computed(() => memoryService.index.size);
const indexVersion = computed(() => memoryService.index.Version);

const importanceLabels: Record<string, string> = { S: "S 不可丢失", A: "A 长期", B: "B 按需", C: "C 可压缩" };

onMounted(async () => {
  await worldStore.loadWorlds();
  const world = worldStore.worlds[0];
  if (!world) return;
  loading.value = true;
  try {
    const runtime = await GameRuntime.load(world.id, mainTimelineId(world.id));
    if (runtime) {
      await memoryService.load(world.id, runtime.timelineId);
      runtime.onAfterCommit(async (events) => {
        await memoryService.onEventsCommitted(world.id, runtime.timelineId, events);
      });
      allMemories.value = memoryService.allMemories();
      loaded.value = true;
    }
  } finally {
    loading.value = false;
  }
});

async function runSearch(): Promise<void> {
  const world = worldStore.worlds[0];
  if (!world) return;
  const runtime = await GameRuntime.load(world.id, mainTimelineId(world.id));
  if (!runtime) return;
  const state = runtime.getState();
  const result = memoryService.search({
    worldId: world.id,
    timelineId: runtime.timelineId,
    entityIds: entityFilter.value ? [entityFilter.value] : [],
    keywords: keywordInput.value ? [keywordInput.value] : [],
    questIds: [...state.quests.values()].filter((q) => q.status === "active").map((q) => q.id),
    locationIds: [],
    currentSeq: state.lastEventSeq,
    topK: 20,
  });
  hits.value = result.hits;
  excluded.value = result.excluded;
}

async function runIntegrity(): Promise<void> {
  const world = worldStore.worlds[0];
  if (!world) return;
  const runtime = await GameRuntime.load(world.id, mainTimelineId(world.id));
  if (!runtime) return;
  const { EventStore } = await import("@/modules/engine/event-store");
  const events = await new EventStore(world.id, runtime.timelineId).loadAll();
  const report = runIntegrityCheck(runtime.getState(), events, memoryService.allMemories());
  integrityProblems.value = report.problems.map((p) => `[${p.severity}] ${p.code}: ${p.detail}`);
}
</script>

<template>
  <div class="memory-view">
    <header class="page-header">
      <h1><Brain :size="22" /> 记忆检索</h1>
      <p class="hint">第三层结构化长期记忆。事件历史永不破坏性压缩；摘要仅为检索辅助。S 级事实不会因摘要丢失。</p>
    </header>

    <section class="panel stats-bar">
      <span class="stat"><strong>{{ indexSize }}</strong> 条记忆</span>
      <span class="stat">索引版本 <strong>v{{ indexVersion }}</strong></span>
      <span class="stat hint">索引随事件提交增量更新；任何变更递增版本号（上下文缓存失效依据）</span>
    </section>

    <section class="panel search-panel">
      <div class="search-row">
        <div class="field">
          <label class="label" for="mem-keyword">关键词</label>
          <input id="mem-keyword" v-model="keywordInput" class="input" type="search" placeholder="如：灯塔、承诺、死亡" @keyup.enter="runSearch" />
        </div>
        <div class="field">
          <label class="label" for="mem-entity">实体过滤（角色 ID）</label>
          <input id="mem-entity" v-model="entityFilter" class="input" type="text" placeholder="留空 = 不限" @keyup.enter="runSearch" />
        </div>
        <button class="btn btn-primary" :disabled="!loaded" @click="runSearch">
          <Search :size="15" /> 检索
        </button>
        <button class="btn" :disabled="!loaded" @click="runIntegrity">
          <ShieldCheck :size="15" /> 完整性检查
        </button>
      </div>
      <p v-if="!loaded && !loading" class="hint">尚未加载记忆：先创建一个世界并开始冒险（阶段 8 开放游戏主界面）。</p>
    </section>

    <section v-if="hits.length > 0" class="results">
      <h2><Filter :size="16" /> 检索结果（{{ hits.length }}）</h2>
      <article v-for="hit in hits" :key="hit.memory.id" class="memory-card panel">
        <div class="memory-head">
          <span class="chip" :class="hit.memory.importanceLevel === 'S' ? 'chip-danger' : hit.memory.importanceLevel === 'A' ? 'chip-warning' : 'chip-info'">
            {{ importanceLabels[hit.memory.importanceLevel] }}
          </span>
          <span class="chip">{{ hit.memory.category }}</span>
          <span class="chip" :class="hit.memory.factKind === 'certain' ? 'chip-success' : 'chip-warning'">{{ hit.memory.factKind }}</span>
          <span class="score">score {{ hit.score.toFixed(3) }}</span>
        </div>
        <p class="memory-content">{{ hit.memory.content }}</p>
        <div class="memory-meta">
          <span>主体：{{ hit.memory.subjectIds.join(", ") || "—" }}</span>
          <span>来源事件：{{ hit.memory.sourceEventIds.length }} 个</span>
          <span v-if="hit.memory.status !== 'active'" class="chip chip-warning">{{ hit.memory.status }}</span>
        </div>
        <details class="breakdown">
          <summary>评分构成（为什么检索到）</summary>
          <ul>
            <li>相关性 {{ hit.breakdown.relevance.toFixed(2) }}（权重 0.30）</li>
            <li>重要性 {{ hit.breakdown.importance.toFixed(2) }}（权重 0.25）</li>
            <li>新近度 {{ hit.breakdown.recency.toFixed(2) }}（权重 0.20）</li>
            <li>因果相关 {{ hit.breakdown.causalRelevance.toFixed(2) }}（权重 0.15）</li>
            <li>实体匹配 {{ hit.breakdown.entityMatch.toFixed(2) }}（权重 0.10）</li>
          </ul>
        </details>
      </article>
    </section>

    <section v-if="excluded.length > 0" class="excluded">
      <h2><Info :size="16" /> 被排除的记忆（{{ excluded.length }}）</h2>
      <ul>
        <li v-for="item in excluded.slice(0, 20)" :key="item.memoryId">
          <code>{{ item.memoryId }}</code> — {{ item.reason }}
        </li>
      </ul>
    </section>

    <section v-if="integrityProblems.length > 0" class="integrity panel">
      <h2>完整性问题（{{ integrityProblems.length }}）</h2>
      <ul>
        <li v-for="problem in integrityProblems" :key="problem">{{ problem }}</li>
      </ul>
    </section>
    <section v-else-if="integrityProblems.length === 0 && loaded" class="hint">完整性检查未发现问题（点击按钮执行）。</section>
  </div>
</template>

<style scoped>
.memory-view {
  max-width: 960px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.page-header h1 {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--text-2xl);
  margin-bottom: var(--space-2);
}

.stats-bar {
  display: flex;
  gap: var(--space-6);
  padding: var(--space-3) var(--space-5);
  align-items: baseline;
  flex-wrap: wrap;
}

.stat strong {
  color: var(--accent);
  font-family: var(--font-mono);
}

.search-panel {
  padding: var(--space-5);
}

.search-row {
  display: flex;
  gap: var(--space-4);
  align-items: flex-end;
  flex-wrap: wrap;
}

.search-row .field {
  flex: 1;
  min-width: 200px;
}

.results h2,
.excluded h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.memory-card {
  padding: var(--space-4);
  margin-bottom: var(--space-3);
}

.memory-head {
  display: flex;
  gap: var(--space-2);
  align-items: center;
  margin-bottom: var(--space-3);
  flex-wrap: wrap;
}

.score {
  margin-left: auto;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent);
}

.memory-content {
  font-size: var(--text-sm);
  color: var(--text-primary);
  margin: 0 0 var(--space-3);
}

.memory-meta {
  display: flex;
  gap: var(--space-4);
  font-size: var(--text-xs);
  color: var(--text-muted);
  flex-wrap: wrap;
}

.breakdown {
  margin-top: var(--space-3);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.breakdown summary {
  cursor: pointer;
  color: var(--accent);
}

.breakdown ul {
  margin: var(--space-2) 0 0;
  padding-left: var(--space-5);
}

.excluded ul,
.integrity ul {
  margin: 0;
  padding-left: var(--space-5);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.excluded code,
.integrity code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent);
}

.integrity {
  padding: var(--space-5);
  border-color: rgba(229, 100, 94, 0.3);
}
</style>
