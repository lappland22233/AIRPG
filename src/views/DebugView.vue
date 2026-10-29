<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { Bug, Search, RefreshCw } from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { listTimelineRows, loadTimelineEvents, loadSnapshots, recentRequestLogs } from "@/modules/save/save-query";
import { estimateStorageUsage } from "@/modules/save/maintenance-service";
import { memoryService } from "@/modules/memory/memory-service";
import { agentQueryCache, agentPrefixCache } from "@/modules/ai/agent-cache";
import { contextCache, providerCacheTracker } from "@/modules/ai/cache-manager";
import { pluginManager } from "@/modules/plugin/plugin-manager";
import { formulaRegistry } from "@/modules/engine/formula/formula-registry";
import { useNetworkDebug, setNetworkDebugEnabled, clearNetworkDebug } from "@/modules/debug/network-debug";
import type { GameEvent, MemoryRecord, PluginInstance, RequestLog, RetrievalHit, Snapshot } from "@/types";

type TabId = "overview" | "events" | "state" | "quests" | "items" | "memories" | "retrieval" | "network" | "requests" | "cache" | "plugins" | "perf";

const tabs: Array<{ id: TabId; label: string }> = [
  { id: "overview", label: "概览" },
  { id: "events", label: "事件日志" },
  { id: "state", label: "状态" },
  { id: "quests", label: "任务" },
  { id: "items", label: "物品" },
  { id: "memories", label: "记忆" },
  { id: "retrieval", label: "检索" },
  { id: "network", label: "实时网络请求" },
  { id: "requests", label: "历史 AI 请求" },
  { id: "cache", label: "缓存" },
  { id: "plugins", label: "插件" },
  { id: "perf", label: "性能与规则" },
];

const worldStore = useWorldStore();
const game = useGameStore();
const { showError } = useToast();
const network = useNetworkDebug();

const tab = ref<TabId>("overview");
const worldId = ref<string | null>(null);
const events = ref<GameEvent[]>([]);
const memories = ref<MemoryRecord[]>([]);
const requests = ref<RequestLog[]>([]);
const snapshots = ref<Snapshot[]>([]);
const plugins = ref<PluginInstance[]>([]);
const storage = ref<{ usage: number; quota: number } | null>(null);
const retrievalKeyword = ref("");
const retrievalHits = ref<RetrievalHit[]>([]);

const worlds = computed(() => worldStore.worlds);
const activeWorld = computed(() => !!worldId.value && game.worldId === worldId.value && game.isReady);
const stateSummary = computed(() => activeWorld.value ? game.getRuntime()?.serialize() ?? null : null);
const inspectedTimelineId = ref<string | null>(null);
let loadVersion = 0;

async function loadAll(): Promise<void> {
  const version = ++loadVersion;
  const selectedWorld = worldId.value;
  // Clear old world data immediately, including when there is no world yet.
  events.value = [];
  snapshots.value = [];
  requests.value = [];
  memories.value = [];
  retrievalHits.value = [];
  inspectedTimelineId.value = null;
  try {
    const [rows, requestRows, storageEstimate] = await Promise.all([
      selectedWorld ? listTimelineRows(selectedWorld) : Promise.resolve([]),
      selectedWorld ? recentRequestLogs(selectedWorld) : Promise.resolve([]),
      estimateStorageUsage(),
    ]);
    const timeline = activeWorld.value && game.timelineId ? game.timelineId : rows[0]?.meta.id ?? null;
    const [timelineEvents, timelineSnapshots] = timeline
      ? await Promise.all([loadTimelineEvents(timeline), loadSnapshots(timeline)])
      : [[], []];
    if (version !== loadVersion || selectedWorld !== worldId.value) return;
    inspectedTimelineId.value = timeline;
    events.value = timelineEvents.sort((a, b) => b.seq - a.seq);
    snapshots.value = timelineSnapshots.sort((a, b) => b.seq - a.seq);
    requests.value = requestRows;
    memories.value = activeWorld.value ? memoryService.allMemories() : [];
    plugins.value = pluginManager.list();
    storage.value = storageEstimate;
  } catch (e) {
    if (version === loadVersion) showError((e as Error).message);
  }
}

onMounted(async () => {
  try {
    await worldStore.loadWorlds();
    // Assigning a world triggers the watcher; don't start a second load.
    const initialWorld = game.worldId ?? worldStore.worlds[0]?.id ?? null;
    if (initialWorld) worldId.value = initialWorld;
    else await loadAll();
  } catch (e) {
    showError((e as Error).message);
  }
});

watch(worldId, () => { void loadAll(); });

function runRetrieval(): void {
  if (!activeWorld.value || !game.timelineId || !worldId.value) return;
  const result = memoryService.search({
    worldId: worldId.value,
    timelineId: game.timelineId,
    entityIds: [],
    keywords: retrievalKeyword.value ? [retrievalKeyword.value] : [],
    questIds: [],
    locationIds: [],
    currentSeq: game.lastEventSeq,
    currentWorldTime: game.worldTime,
    topK: 20,
  });
  retrievalHits.value = result.hits;
}

function cacheStats() {
  return contextCache.stats();
}
function providerStats() {
  return providerCacheTracker.summary();
}
function percent(value: number | null): string {
  return value === null ? "未知" : `${(value * 100).toFixed(1)}%`;
}
</script>

<template>
  <div class="debug-view">
    <header class="page-header">
      <h1><Bug :size="22" /> 调试面板</h1>
      <div class="controls">
        <select v-model="worldId" class="select" aria-label="调试世界">
          <option :value="null">未选择世界</option>
          <option v-for="w in worlds" :key="w.id" :value="w.id">{{ w.name }}</option>
        </select>
        <button class="btn btn-sm" @click="loadAll"><RefreshCw :size="14" /> 刷新</button>
      </div>
    </header>

    <div class="debug-mode">
      <label><input type="checkbox" :checked="network.enabled" @change="setNetworkDebugEnabled(($event.target as HTMLInputElement).checked)" /> 开启实时 Debug 模式</label>
      <span class="hint">仅在本页面内存中记录；关闭或刷新后清除。正文可能包含私人内容，任意秘密无法保证自动识别。</span>
    </div>

    <nav class="tabs" aria-label="调试标签">
      <button
        v-for="t in tabs"
        :key="t.id"
        class="tab"
        :class="{ active: tab === t.id }"
        @click="tab = t.id"
      >
        {{ t.label }}
      </button>
    </nav>

    <section v-if="tab === 'overview'" class="panel">
      <h2>概览</h2>
      <ul class="kv">
        <li><span>世界</span><strong>{{ worldStore.worlds.find((w) => w.id === worldId)?.name ?? "—" }}</strong></li>
        <li><span>时间线</span><strong>{{ inspectedTimelineId ?? "—" }}</strong></li>
        <li><span>回合</span><strong>{{ activeWorld ? game.turnCount : "—" }}</strong></li>
        <li><span>最后事件 seq</span><strong>{{ activeWorld ? game.lastEventSeq : "—" }}</strong></li>
        <li><span>世界时间</span><strong>{{ activeWorld ? game.worldTime : "—" }}</strong></li>
        <li><span>角色数</span><strong>{{ activeWorld ? game.characters.length : "—" }}</strong></li>
        <li><span>任务数</span><strong>{{ activeWorld ? game.quests.length : "—" }}</strong></li>
        <li><span>事件数</span><strong>{{ events.length }}</strong></li>
        <li><span>存储</span><strong>{{ storage ? `${(storage.usage / 1048576).toFixed(2)} MB` : "未知" }}</strong></li>
      </ul>
    </section>

    <section v-else-if="tab === 'events'" class="panel">
      <h2>事件日志（{{ events.length }}）</h2>
      <table class="grid-table">
        <thead><tr><th>seq</th><th>类型</th><th>actor</th><th>重要度</th></tr></thead>
        <tbody>
          <tr v-for="e in events.slice(0, 200)" :key="e.id">
            <td>{{ e.seq }}</td><td><code>{{ e.type }}</code></td><td>{{ e.actorId ?? "—" }}</td><td>{{ e.importance }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="events.length > 200" class="hint">仅显示最近 200 条。</p>
    </section>

    <section v-else-if="tab === 'state'" class="panel">
      <h2>权威状态（序列化）</h2>
      <p v-if="!activeWorld" class="hint">仅可查看当前已加载游戏的运行时状态。</p>
      <pre class="code-block">{{ JSON.stringify({ characters: stateSummary?.characters.length, quests: stateSummary?.quests.length, items: stateSummary?.items.length, locations: stateSummary?.locations.length, factionRelations: stateSummary?.factionRelations }, null, 2) }}</pre>
    </section>

    <section v-else-if="tab === 'quests'" class="panel">
      <h2>任务（{{ activeWorld ? game.quests.length : 0 }}）</h2>
      <p v-if="!activeWorld" class="hint">仅可查看当前已加载游戏的任务。</p>
      <table class="grid-table">
        <thead><tr><th>任务</th><th>状态</th><th>阶段</th><th>目标</th></tr></thead>
        <tbody>
          <tr v-for="q in activeWorld ? game.quests : []" :key="q.id">
            <td>{{ q.title }}</td><td>{{ q.status }}</td><td>{{ q.stage }}</td>
            <td>{{ q.objectives.filter((o) => o.completed).length }}/{{ q.objectives.length }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section v-else-if="tab === 'items'" class="panel">
      <h2>物品实例（{{ stateSummary?.items.length ?? 0 }}）</h2>
      <table class="grid-table">
        <thead><tr><th>实例</th><th>物品</th><th>数量</th><th>持有者</th></tr></thead>
        <tbody>
          <tr v-for="item in stateSummary?.items ?? []" :key="item.id">
            <td><code>{{ item.id.slice(0, 8) }}</code></td><td>{{ item.itemId }}</td><td>{{ item.quantity }}</td><td>{{ item.ownerId ?? "—" }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section v-else-if="tab === 'memories'" class="panel">
      <h2>结构化记忆（{{ memories.length }}）</h2>
      <p v-if="!activeWorld" class="hint">仅可查看当前已加载游戏的记忆。</p>
      <ul class="memory-list">
        <li v-for="m in memories.slice(0, 100)" :key="m.id">
          <span class="chip" :class="m.importanceLevel === 'S' ? 'chip-danger' : 'chip-info'">{{ m.importanceLevel }}</span>
          <span class="chip">{{ m.category }}</span>
          {{ m.content }}
          <span v-if="m.status !== 'active'" class="chip chip-warning">{{ m.status }}</span>
        </li>
      </ul>
    </section>

    <section v-else-if="tab === 'retrieval'" class="panel">
      <h2>检索</h2>
      <div class="inline">
        <input v-model="retrievalKeyword" class="input" placeholder="关键词" @keyup.enter="runRetrieval" />
        <button class="btn btn-sm" :disabled="!activeWorld" @click="runRetrieval"><Search :size="14" /> 检索</button>
      </div>
      <ul class="memory-list">
        <li v-for="hit in retrievalHits" :key="hit.memory.id">
          <span class="score">{{ hit.score.toFixed(3) }}</span> {{ hit.memory.content }}
        </li>
      </ul>
      <p v-if="retrievalHits.length === 0" class="hint">无结果。</p>
    </section>

    <section v-else-if="tab === 'network'" class="panel">
      <div class="network-heading">
        <h2>实时网络请求（{{ network.records.length }}）</h2>
        <button class="btn btn-sm" :disabled="network.records.length === 0" @click="clearNetworkDebug">清空记录</button>
      </div>
      <p class="hint">显示主页面发起的 fetch 和 XMLHttpRequest；资源加载、隔离 iframe 和浏览器未开放的跨域内容可能不可见。认证信息会脱敏，超出容量的正文会截断。</p>
      <p v-if="!network.enabled" class="hint">开启实时 Debug 模式后，新的请求会显示在这里。</p>
      <p v-else-if="network.records.length === 0" class="hint">等待新的请求。</p>
      <div class="network-list">
        <details v-for="record in network.records" :key="record.id" class="network-record">
          <summary>
            <span>{{ new Date(record.startedAt).toLocaleTimeString() }}</span>
            <strong>{{ record.method }}</strong>
            <code>{{ record.url }}</code>
            <span>{{ record.status }}<template v-if="record.statusCode"> · HTTP {{ record.statusCode }}</template></span>
            <span v-if="record.durationMs !== undefined">{{ record.durationMs }} ms</span>
          </summary>
          <p v-if="record.error" class="hint">错误：{{ record.error }}</p>
          <p v-if="record.truncated" class="hint">内容已截断或不可读取。</p>
          <h3>请求头</h3><pre class="code-block">{{ record.requestHeaders ? JSON.stringify(record.requestHeaders, null, 2) : "无或不可读取" }}</pre>
          <h3>请求正文</h3><pre class="code-block">{{ record.requestBody || "无或不可读取" }}</pre>
          <h3>响应头</h3><pre class="code-block">{{ record.responseHeaders ? JSON.stringify(record.responseHeaders, null, 2) : "无或不可读取" }}</pre>
          <h3>响应正文</h3><pre class="code-block">{{ record.responseBody || "无或等待中" }}</pre>
        </details>
      </div>
    </section>

    <section v-else-if="tab === 'requests'" class="panel">
      <h2>请求日志（最近 {{ requests.length }}）</h2>
      <table class="grid-table">
        <thead><tr><th>时间</th><th>模型</th><th>状态</th><th>耗时</th><th>重试</th><th>质量</th></tr></thead>
        <tbody>
          <tr v-for="log in requests" :key="log.id">
            <td>{{ new Date(log.createdAt).toLocaleTimeString() }}</td>
            <td>{{ log.modelName }}</td>
            <td>
              {{ log.status }}
              <!-- 失败分类（401/429/5xx/timeout/invalid_json…）：排障时先看这里 -->
              <span v-if="log.errorType" class="hint">（{{ log.errorType }}）</span>
            </td>
            <td>{{ log.durationMs }}ms</td>
            <td>{{ log.retryCount }}</td>
            <td>{{ log.qualityScore ? log.qualityScore.overall.toFixed(2) : "—" }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="requests.length === 0" class="hint">暂无请求日志。</p>
    </section>

    <section v-else-if="tab === 'cache'" class="panel">
      <h2>缓存</h2>
      <h3>Agent 本地缓存（本次页面）</h3>
      <ul class="kv">
        <li><span>查询缓存条目 / 命中率</span><strong>{{ agentQueryCache.stats().size }} / {{ percent(agentQueryCache.stats().hitRate) }}</strong></li>
        <li><span>稳定提示词条目 / 命中率</span><strong>{{ agentPrefixCache.stats().size }} / {{ percent(agentPrefixCache.stats().hitRate) }}</strong></li>
      </ul>
      <h3>旧接口兼容缓存</h3>
      <ul class="kv">
        <li><span>条目</span><strong>{{ cacheStats().size }}</strong></li>
        <li><span>命中</span><strong>{{ cacheStats().hits }}</strong></li>
        <li><span>未命中</span><strong>{{ cacheStats().misses }}</strong></li>
        <li><span>命中率</span><strong>{{ percent(cacheStats().hitRate) }}</strong></li>
        <li><span>失效</span><strong>{{ cacheStats().invalidations }}</strong></li>
      </ul>
      <h3>供应商 Prompt 缓存</h3>
      <ul class="kv">
        <li><span>请求</span><strong>{{ providerStats().requests }}</strong></li>
        <li><span>缓存读取 Token</span><strong>{{ providerStats().providerReportsCache ? providerStats().cachedReadTokens : "未知" }}</strong></li>
        <li><span>命中率</span><strong>{{ percent(providerStats().readHitRate) }}</strong></li>
      </ul>
    </section>

    <section v-else-if="tab === 'plugins'" class="panel">
      <h2>插件（{{ plugins.length }}）</h2>
      <table class="grid-table">
        <thead><tr><th>ID</th><th>版本</th><th>状态</th><th>授权</th><th>扩展点</th><th>失败</th></tr></thead>
        <tbody>
          <tr v-for="p in plugins" :key="p.id">
            <td>{{ p.id }}</td>
            <td>{{ p.manifest.version }}</td>
            <td>{{ p.status }}</td>
            <td>{{ p.grantedPermissions.length }}/{{ p.manifest.permissions.length }}</td>
            <td>{{ pluginManager.diagnostics(p.id)?.extensionCount ?? 0 }}</td>
            <td>{{ p.errorInfo?.failures ?? 0 }}</td>
          </tr>
        </tbody>
      </table>
      <p v-if="plugins.length === 0" class="hint">未安装插件。</p>
    </section>

    <section v-else-if="tab === 'perf'" class="panel">
      <h2>性能与规则</h2>
      <h3>快照（{{ snapshots.length }}）</h3>
      <ul class="kv">
        <li v-for="s in snapshots.slice(0, 10)" :key="s.id"><span>seq {{ s.seq }} · {{ s.trigger }}</span><strong>回合 {{ s.turnCount }}</strong></li>
        <li v-if="snapshots.length === 0" class="hint">无快照</li>
      </ul>
      <h3>规则版本历史</h3>
      <ul class="kv">
        <li v-for="(h, i) in formulaRegistry.getHistory()" :key="i">
          <span>v{{ h.version }} · {{ h.changedBy }}</span><strong>{{ h.changeNote ?? "—" }}</strong>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.debug-view {
  max-width: 1100px;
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

.controls {
  display: flex;
  gap: var(--space-2);
  align-items: center;
}

.controls .select {
  min-width: 180px;
}

.debug-mode, .network-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
}

.debug-mode label { cursor: pointer; }
.network-list { display: flex; flex-direction: column; gap: var(--space-2); margin-top: var(--space-3); }
.network-record { border: 1px solid var(--border-subtle); border-radius: var(--radius-md); padding: var(--space-2); }
.network-record summary { cursor: pointer; display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
.network-record summary code { overflow-wrap: anywhere; flex: 1; min-width: 12rem; }
.network-record .code-block { max-height: 24rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }

.tabs {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: var(--space-2);
}

.tab {
  padding: var(--space-1) var(--space-3);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-secondary);
  background: transparent;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  cursor: pointer;
}

.tab:hover {
  background: var(--bg-hover);
}

.tab.active {
  color: var(--accent);
  background: var(--accent-dim);
  border-color: var(--border-accent);
}

.panel {
  padding: var(--space-5);
}

.panel h2 {
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.panel h3 {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  margin: var(--space-4) 0 var(--space-2);
}

.kv {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.kv li {
  display: flex;
  justify-content: space-between;
  gap: var(--space-3);
  font-size: var(--text-sm);
  padding: var(--space-1) 0;
  border-bottom: 1px solid var(--border-subtle);
}

.kv span {
  color: var(--text-muted);
}

.grid-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.grid-table th,
.grid-table td {
  text-align: left;
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

code {
  font-family: var(--font-mono);
  color: var(--accent);
}

.code-block {
  background: var(--bg-inset);
  border-radius: var(--radius-md);
  padding: var(--space-3);
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  overflow-x: auto;
}

.inline {
  display: flex;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}

.memory-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.memory-list li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.score {
  font-family: var(--font-mono);
  color: var(--accent);
}
</style>
