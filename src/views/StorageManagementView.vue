<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { Archive, ArrowLeft, ChevronLeft, ChevronRight, Download, FolderOpen, HardDrive, RefreshCw, Search, Trash2, X } from "@lucide/vue";
import { useToast } from "@/app/composables/useToast";
import { useWorldStore } from "@/app/stores/world";
import { describePersistence, estimateStorageUsage } from "@/modules/save/maintenance-service";
import {
  compressRequestLogs,
  clampPageIndex,
  deleteRequestLogs,
  formatStorageBytes,
  loadRequestLogStorageReport,
} from "@/modules/ai/request-log-management";
import { requestLogSizeBytes, REQUEST_LOG_STORAGE_LIMIT_BYTES } from "@/modules/ai/request-log-storage";
import { formatDateTime } from "@/utils/format";
import type { RequestLog } from "@/types/ai";

const { showError, showSuccess } = useToast();
const PAGE_SIZE = 50;
const logs = ref<RequestLog[]>([]);
const worldNames = ref<Record<string, string>>({});
const storageUsage = ref<number | null>(null);
const persistenceText = ref("检测中…");
const filterText = ref("");
const statusFilter = ref("all");
const page = ref(0);
const selectedIds = ref<string[]>([]);
const activeLogId = ref<string | null>(null);
const loading = ref(true);
const busy = ref(false);
const compressionSupported = typeof CompressionStream !== "undefined";
const isDesktop = computed(() => Boolean(typeof window !== "undefined" && window.electronAPI?.isElectron));

async function openUserDataFolder(): Promise<void> {
  if (window.electronAPI?.openUserDataFolder) {
    try {
      await window.electronAPI.openUserDataFolder();
      showSuccess("已在 Windows 资源管理器中打开应用数据目录");
    } catch (e) {
      showError(`打开目录失败：${(e as Error).message}`);
    }
  }
}

const usageBytes = computed(() => logs.value.reduce((sum, log) => sum + requestLogSizeBytes(log), 0));
const usagePercent = computed(() => Math.min(100, usageBytes.value / REQUEST_LOG_STORAGE_LIMIT_BYTES * 100));
const filteredLogs = computed(() => {
  const query = filterText.value.trim().toLocaleLowerCase();
  return logs.value.filter((log) => {
    if (statusFilter.value !== "all" && log.status !== statusFilter.value) return false;
    if (!query) return true;
    const searchable = [
      worldName(log), log.modelName, log.providerId, log.promptVersion,
      log.errorType, log.errorMessageSanitized, log.diagnostics?.localParse,
    ].filter(Boolean).join(" ").toLocaleLowerCase();
    return searchable.includes(query);
  });
});
const pageCount = computed(() => Math.max(1, Math.ceil(filteredLogs.value.length / PAGE_SIZE)));
const visibleLogs = computed(() => filteredLogs.value.slice(page.value * PAGE_SIZE, (page.value + 1) * PAGE_SIZE));
const selectedLogs = computed(() => logs.value.filter((log) => selectedIds.value.includes(log.id)));
const selectedOnPage = computed(() => visibleLogs.value.length > 0 && visibleLogs.value.every((log) => selectedIds.value.includes(log.id)));
const activeLog = computed(() => logs.value.find((log) => log.id === activeLogId.value) ?? null);

const statusLabels: Record<RequestLog["status"], string> = {
  success: "成功", error: "失败", timeout: "超时", aborted: "已取消",
};

function worldName(log: RequestLog): string {
  if (log.channel === "world-gen" || log.timelineId === "world-gen") return "世界生成";
  return worldNames.value[log.worldId] ?? `已删除的世界 · ${log.worldId.slice(0, 8)}`;
}

async function refresh(): Promise<void> {
  loading.value = true;
  try {
    const [report, estimate, worlds, persistence] = await Promise.all([
      loadRequestLogStorageReport(),
      estimateStorageUsage(),
      (async () => {
        const store = useWorldStore();
        await store.loadWorlds();
        return store.worlds;
      })(),
      describePersistence(),
    ]);
    logs.value = report.logs;
    storageUsage.value = estimate?.usage ?? null;
    persistenceText.value = persistence;
    worldNames.value = Object.fromEntries(worlds.map((world) => [world.id, world.name]));
    const existing = new Set(report.logs.map((log) => log.id));
    selectedIds.value = selectedIds.value.filter((id) => existing.has(id));
  } catch (error) {
    showError(`读取本地存储失败：${(error as Error).message}`);
  } finally {
    loading.value = false;
  }
}

function toggleSelected(id: string): void {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((selected) => selected !== id)
    : [...selectedIds.value, id];
}

function togglePageSelection(): void {
  const pageIds = new Set(visibleLogs.value.map((log) => log.id));
  selectedIds.value = selectedOnPage.value
    ? selectedIds.value.filter((id) => !pageIds.has(id))
    : [...new Set([...selectedIds.value, ...pageIds])];
}

async function deleteRows(rows: RequestLog[]): Promise<void> {
  if (!rows.length || busy.value) return;
  const label = rows.length === 1 ? `《${worldName(rows[0])}》的一条调用记录` : `${rows.length} 条调用记录`;
  if (!window.confirm(`确定删除${label}吗？删除后无法恢复。`)) return;
  busy.value = true;
  try {
    await deleteRequestLogs(rows.map((row) => row.id));
    const removed = new Set(rows.map((row) => row.id));
    selectedIds.value = selectedIds.value.filter((id) => !removed.has(id));
    if (activeLogId.value && removed.has(activeLogId.value)) activeLogId.value = null;
    await refresh();
    showSuccess(`已删除 ${rows.length} 条调用记录`);
  } catch (error) {
    showError(`删除失败：${(error as Error).message}`);
  } finally {
    busy.value = false;
  }
}

async function exportRows(rows: RequestLog[], filename: string): Promise<void> {
  if (!rows.length || busy.value) return;
  if (!compressionSupported) {
    showError("此浏览器不支持 gzip 压缩导出，请升级浏览器后重试");
    return;
  }
  busy.value = true;
  try {
    const blob = await compressRequestLogs(rows);
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showSuccess(`已压缩导出 ${rows.length} 条调用记录（${formatStorageBytes(blob.size)}）`);
  } catch (error) {
    showError(`压缩导出失败：${(error as Error).message}`);
  } finally {
    busy.value = false;
  }
}

function datedName(prefix: string): string {
  return `${prefix}-${new Date().toISOString().slice(0, 10)}.json.gz`;
}

watch([filterText, statusFilter], () => { page.value = 0; });
watch(pageCount, (count) => {
  // A refresh or deletion can remove the last row on the current page.
  page.value = clampPageIndex(page.value, count);
});
onMounted(() => { void refresh(); });
</script>

<template>
  <div class="storage-page">
    <header class="storage-header">
      <div class="header-title">
        <RouterLink to="/" class="btn btn-ghost btn-icon" aria-label="返回首页"><ArrowLeft :size="18" /></RouterLink>
        <div><span class="eyebrow">LOCAL DATA</span><h1>存储管理</h1><p class="hint">管理本机保存的 AI 调用诊断记录与导出备份。</p></div>
      </div>
      <div style="display: flex; gap: var(--space-2);">
        <button v-if="isDesktop" class="btn btn-primary" @click="openUserDataFolder"><FolderOpen :size="15" /> 打开数据目录</button>
        <button class="btn" :disabled="loading || busy" @click="refresh"><RefreshCw :size="15" /> 刷新</button>
      </div>
    </header>

    <section class="storage-overview panel" aria-label="存储用量">
      <div class="overview-title"><div><span class="eyebrow">AI CALL LOGS</span><h2>世界调用记录</h2></div><strong>{{ formatStorageBytes(usageBytes) }} <small>/ {{ formatStorageBytes(REQUEST_LOG_STORAGE_LIMIT_BYTES) }}</small></strong></div>
      <div class="usage-track" role="progressbar" :aria-valuenow="Math.round(usagePercent)" aria-valuemin="0" aria-valuemax="100" aria-label="调用记录存储上限使用比例"><span :style="{ width: `${usagePercent}%` }" /></div>
      <div class="overview-meta"><span>{{ logs.length.toLocaleString() }} 条调用记录</span><span>浏览器本地存储总占用：{{ storageUsage === null ? "不可用" : formatStorageBytes(storageUsage) }}</span><span>{{ persistenceText }}</span><span>调用记录按总大小限制为 20 MB，空间不足时自动删除最早记录</span></div>
    </section>

    <section class="records panel" aria-labelledby="records-title">
      <header class="records-header">
        <div><h2 id="records-title">调用记录 <small>{{ filteredLogs.length.toLocaleString() }}</small></h2><p class="hint">提示词、原始响应与本地解析结果均保留在本机。超大单条记录才会截断。</p></div>
        <div class="export-actions">
          <button class="btn btn-sm" :disabled="busy || !selectedLogs.length || !compressionSupported" @click="exportRows(selectedLogs, datedName('worldloom-ai-calls-selected'))"><Archive :size="14" /> 导出所选（{{ selectedLogs.length }}）</button>
          <button class="btn btn-primary btn-sm" :disabled="busy || !logs.length || !compressionSupported" @click="exportRows(logs, datedName('worldloom-ai-calls'))"><Download :size="14" /> 压缩导出全部</button>
        </div>
      </header>
      <p v-if="!compressionSupported" class="hint compression-warning">当前浏览器不支持 gzip 压缩导出，请使用新版浏览器。</p>

      <div class="record-toolbar">
        <label class="search-box"><Search :size="15" /><input v-model="filterText" type="search" placeholder="搜索世界、模型或错误" aria-label="搜索调用记录" /><button v-if="filterText" class="clear-search" aria-label="清空搜索" @click="filterText = ''"><X :size="14" /></button></label>
        <label class="status-filter">状态<select v-model="statusFilter" aria-label="筛选调用记录状态"><option value="all">全部</option><option value="success">成功</option><option value="error">失败</option><option value="timeout">超时</option><option value="aborted">已取消</option></select></label>
        <button class="btn btn-danger btn-sm" :disabled="busy || !selectedLogs.length" @click="deleteRows(selectedLogs)"><Trash2 :size="14" /> 删除所选</button>
      </div>

      <div v-if="selectedIds.length" class="selection-bar"><label><input type="checkbox" :checked="selectedOnPage" @change="togglePageSelection" /> 选择本页</label><span>已选 {{ selectedIds.length }} 条</span><button class="btn btn-ghost btn-sm" @click="selectedIds = []">取消选择</button></div>

      <div v-if="loading" class="empty-state hint">正在读取本机调用记录…</div>
      <div v-else-if="!visibleLogs.length" class="empty-state"><HardDrive :size="24" /><strong>{{ logs.length ? "没有符合条件的记录" : "尚无 AI 调用记录" }}</strong><span class="hint">新的世界生成、叙事和交易请求会自动记在这里。</span></div>
      <ul v-else class="record-list">
        <li v-for="row in visibleLogs" :key="row.id" class="record-item" :class="{ active: activeLogId === row.id }">
          <label class="record-select"><input type="checkbox" :checked="selectedIds.includes(row.id)" :aria-label="`选择 ${worldName(row)} 调用记录`" @change="toggleSelected(row.id)" /></label>
          <button class="record-main" @click="activeLogId = activeLogId === row.id ? null : row.id">
            <span class="record-line"><strong>{{ worldName(row) }}</strong><span class="status-tag" :class="row.status">{{ statusLabels[row.status] }}</span><span class="model-label">{{ row.modelName }}</span></span>
            <span class="record-line secondary"><span>{{ formatDateTime(row.createdAt) }}</span><span>{{ row.channel ?? "调用" }}</span><span>{{ formatStorageBytes(requestLogSizeBytes(row)) }}</span><span v-if="row.errorType || row.errorMessageSanitized" class="failure-text">{{ row.errorType }}<template v-if="row.errorMessageSanitized"> · {{ row.errorMessageSanitized }}</template></span></span>
          </button>
          <button class="btn btn-ghost btn-icon btn-sm delete-one" :disabled="busy" :aria-label="`删除 ${worldName(row)} 的这条调用记录`" title="删除此记录" @click="deleteRows([row])"><Trash2 :size="15" /></button>
        </li>
      </ul>

      <footer v-if="filteredLogs.length > PAGE_SIZE" class="pagination"><span>第 {{ page + 1 }} / {{ pageCount }} 页</span><div><button class="btn btn-ghost btn-sm btn-icon" aria-label="上一页" :disabled="page <= 0" @click="page--"><ChevronLeft :size="16" /></button><button class="btn btn-ghost btn-sm btn-icon" aria-label="下一页" :disabled="page + 1 >= pageCount" @click="page++"><ChevronRight :size="16" /></button></div></footer>
    </section>

    <section v-if="activeLog" class="diagnostic panel" aria-labelledby="active-log-title">
      <header><div><span class="eyebrow">REQUEST DETAILS</span><h2 id="active-log-title">{{ worldName(activeLog) }} · {{ statusLabels[activeLog.status] }}</h2></div><button class="btn btn-ghost btn-icon btn-sm" aria-label="关闭调用详情" @click="activeLogId = null"><X :size="16" /></button></header>
      <p v-if="activeLog.errorMessageSanitized || activeLog.errorType" class="error-box"><strong>{{ activeLog.errorType }}</strong><span>{{ activeLog.errorMessageSanitized }}</span></p>
      <p class="parse-box"><strong>本地解析 / 校验</strong><span>{{ activeLog.diagnostics?.localParse ?? "这条记录没有本地解析快照。" }}</span></p>
      <details v-if="activeLog.diagnostics" class="trace"><summary>实际提示词 · {{ activeLog.diagnostics.prompt.length }} 条消息</summary><article v-for="(message, index) in activeLog.diagnostics.prompt" :key="index"><strong>{{ message.role }}</strong><pre>{{ message.content }}</pre></article></details>
      <details v-if="activeLog.diagnostics" class="trace"><summary>模型原始响应</summary><pre>{{ activeLog.diagnostics.responseText || "没有收到响应文本" }}</pre></details>
      <p v-if="activeLog.diagnostics?.truncated" class="hint">该单条调用记录超过 20 MB，诊断内容已截断以遵守存储上限。</p>
      <p v-if="!activeLog.diagnostics" class="hint">历史记录没有保存诊断快照；此后新调用会保留完整诊断，直到达到 20 MB 总上限。</p>
    </section>

    <footer class="storage-note hint">压缩备份为 gzip JSON（.json.gz），包含提示词与模型响应，不包含 API 密钥。可用 gzip 工具解压后查看。</footer>
  </div>
</template>

<style scoped>
.storage-page { width: min(1120px, 100%); margin: 0 auto; padding: var(--space-7) var(--space-5) var(--space-10); display: grid; gap: var(--space-5); }
.storage-header,.header-title,.overview-title,.records-header,.record-toolbar,.record-line,.pagination,.diagnostic header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.header-title { justify-content: flex-start; }.header-title h1 { margin: 3px 0; font-size: var(--text-2xl); }.header-title p { margin: 0; font-size: var(--text-sm); }.eyebrow { color: var(--text-muted); font-size: 9px; font-weight: 700; letter-spacing: .14em; }
.storage-overview,.records,.diagnostic { padding: var(--space-5); }.overview-title h2,.records-header h2,.diagnostic h2 { margin-top: 4px; font-size: var(--text-lg); }.overview-title strong { font: 600 var(--text-xl) var(--font-mono); }.overview-title strong small,.records-header h2 small { color: var(--text-muted); font-size: var(--text-sm); font-weight: 500; }
.usage-track { height: 8px; margin: var(--space-4) 0 var(--space-3); overflow: hidden; border-radius: 999px; background: var(--bg-inset); }.usage-track span { display: block; height: 100%; border-radius: inherit; background: linear-gradient(90deg,var(--accent),var(--warning)); transition: width .2s ease; }.overview-meta { display: flex; flex-wrap: wrap; gap: 4px var(--space-5); color: var(--text-muted); font-size: 11px; }
.records-header { align-items: flex-start; }.records-header h2 { margin: 0; }.records-header p { margin: 4px 0 0; font-size: 11px; }.export-actions { display: flex; gap: 7px; flex-wrap: wrap; justify-content: flex-end; }.record-toolbar { justify-content: flex-start; margin: var(--space-4) 0 var(--space-2); padding-bottom: var(--space-3); border-bottom: 1px solid var(--border-subtle); }.search-box { flex: 1; min-width: 180px; display: flex; align-items: center; gap: 7px; padding: 7px 9px; color: var(--text-muted); background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); }.search-box input { min-width: 0; width: 100%; color: var(--text-primary); background: transparent; border: 0; outline: 0; font-size: 12px; }.clear-search { display: inline-flex; color: var(--text-muted); background: transparent; border: 0; cursor: pointer; }.status-filter { display: flex; align-items: center; gap: 6px; color: var(--text-muted); font-size: 11px; }.status-filter select { padding: 7px 8px; color: var(--text-primary); background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); }
.selection-bar { display: flex; align-items: center; gap: var(--space-3); padding: 7px 9px; margin-bottom: 8px; color: var(--text-secondary); background: var(--accent-dim); border-radius: var(--radius-sm); font-size: 11px; }.selection-bar label { display: flex; align-items: center; gap: 6px; }.selection-bar button { margin-left: auto; }
.record-list { display: grid; gap: 4px; max-height: 560px; overflow: auto; margin: 0; padding: 0; list-style: none; }.record-item { display: grid; grid-template-columns: 24px minmax(0,1fr) 32px; align-items: center; gap: 8px; padding: 8px; border: 1px solid transparent; border-radius: var(--radius-sm); }.record-item:hover,.record-item.active { background: var(--bg-hover); border-color: var(--border-subtle); }.record-select { display: grid; place-items: center; }.record-select input,.selection-bar input { accent-color: var(--accent); }.record-main { min-width: 0; display: grid; gap: 4px; text-align: left; color: var(--text-primary); background: transparent; border: 0; cursor: pointer; }.record-line { justify-content: flex-start; min-width: 0; }.record-line strong,.model-label { max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }.status-tag { padding: 2px 6px; border-radius: 99px; color: var(--success); background: var(--success-dim, var(--bg-inset)); font-size: 9px; }.status-tag.error,.status-tag.timeout { color: var(--danger); }.status-tag.aborted { color: var(--warning); }.model-label { color: var(--text-secondary); }.secondary { color: var(--text-muted); font-size: 10px; }.failure-text { min-width: 0; overflow: hidden; color: var(--danger); white-space: nowrap; text-overflow: ellipsis; }.delete-one { color: var(--text-muted); }.delete-one:hover { color: var(--danger); }
.pagination { justify-content: flex-end; margin-top: var(--space-3); color: var(--text-muted); font-size: 11px; }.pagination div { display: flex; }.empty-state { min-height: 160px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--text-secondary); text-align: center; }.empty-state .hint { font-size: 11px; }.diagnostic { display: grid; gap: 10px; }.diagnostic header { align-items: flex-start; }.diagnostic h2 { margin-bottom: 0; }.error-box,.parse-box { display: grid; gap: 4px; padding: 10px; margin: 0; border-left: 2px solid var(--danger); background: var(--bg-inset); font-size: 11px; }.error-box span,.parse-box span { overflow-wrap: anywhere; line-height: 1.55; }.parse-box { border-color: var(--accent); }.trace { border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); overflow: hidden; }.trace summary { padding: 9px 10px; color: var(--text-secondary); background: var(--bg-inset); font-size: 11px; cursor: pointer; }.trace pre { max-height: 320px; overflow: auto; margin: 0; padding: 10px; color: var(--text-secondary); white-space: pre-wrap; overflow-wrap: anywhere; font: 10px/1.55 var(--font-mono); }.trace article + article { border-top: 1px solid var(--border-subtle); }.trace article strong { display: block; padding: 8px 10px 0; color: var(--accent); font-size: 10px; }.storage-note { font-size: 10px; }
.compression-warning { margin: 8px 0 0; color: var(--warning); font-size: 11px; }
@media (max-width: 760px) { .storage-page { padding: var(--space-5) var(--space-3) var(--space-8); }.storage-header,.records-header { align-items: flex-start; }.records-header,.record-toolbar { flex-direction: column; align-items: stretch; }.export-actions { justify-content: flex-start; }.overview-title { align-items: flex-start; flex-direction: column; }.record-line { flex-wrap: wrap; }.record-line strong,.model-label { max-width: 45vw; }.secondary { gap: 4px 10px; }.record-item { grid-template-columns: 22px minmax(0,1fr) 30px; }.storage-header > .btn { flex-shrink: 0; } }
</style>
