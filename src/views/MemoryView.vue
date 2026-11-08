<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import { useRoute } from "vue-router";
import { Search, Brain, ShieldCheck, Filter, Info, Sparkles, Eye, Tag, Link2, Trash2 } from "@lucide/vue";
import { memoryService } from "@/modules/memory/memory-service";
import { batchEmbedMemories, type BatchEmbeddingProgress } from "@/modules/memory/memory-embedding-batch";
import { modelNameForTask } from "@/modules/ai/ai-config-resolver";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { manageMemoriesWithAi } from "@/modules/memory/ai-memory-manager";
import { useWorldStore } from "@/app/stores/world";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { mainTimelineId } from "@/modules/save/save-query";
import { routeTimeline } from "@/app/timeline-route";
import { resolveAiConfigForWorld } from "@/modules/ai/ai-config-resolver";
import { useToast } from "@/app/composables/useToast";
import { EventStore } from "@/modules/engine/event-store";
import { getAllRequestLogs } from "@/modules/ai/request-log-management";
import { getTimeline } from "@/modules/save/timeline-manager";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";
import {
  clearOneTimelineContextCorrection,
  clearTimelineContextCorrections,
  clearWorldPromptCorrections,
  handleRuntimeFailures,
  removeWorldPromptCorrection,
} from "@/modules/memory/error-correction-service";
import { deepClone } from "@/utils/clone";
import type { AiConfig, ContextCorrectionIssue, MemoryRecord, RetrievalHit, MemoryPromptCorrection } from "@/types";
import type { RequestLog } from "@/types/ai";
import { formatDateTime } from "@/utils/format";

type NarrativeConflictDiagnostic = NonNullable<NonNullable<RequestLog["diagnostics"]>["narrativeConflicts"]>[number];

const worldStore = useWorldStore();
const route = useRoute();
const { showError, showSuccess } = useToast();
const keywordInput = ref("");
const entityFilter = ref("");
const loading = ref(false);
const loaded = ref(false);
const hits = ref<RetrievalHit[]>([]);
const excluded = ref<Array<{ memoryId: string; reason: string }>>([]);
const integrityProblems = ref<string[]>([]);
const integrityChecked = ref(false);

const allMemories = ref<MemoryRecord[]>([]);
const activeWorldId = ref("");
const activeTimelineId = ref("");
const activeConfig = ref<AiConfig | null>(null);
const parseFailureReports = ref<RequestLog[]>([]);
const narrativeConflictReports = ref<RequestLog[]>([]);
const worldValidationReports = ref<RequestLog[]>([]);
const contextCorrections = ref<ContextCorrectionIssue[]>([]);
const managing = ref(false);
const selectedMemoryId = ref<string | null>(null);
const indexSize = computed(() => memoryService.index.size);
const indexVersion = computed(() => memoryService.index.Version);
const sortedMemories = computed(() => [...allMemories.value].sort((a, b) => b.createdAt - a.createdAt));
const selectedMemory = computed(() => allMemories.value.find((memory) => memory.id === selectedMemoryId.value) ?? null);
const activeWorld = computed(() => worldStore.worlds.find((world) => world.id === activeWorldId.value) ?? null);
const promptCorrections = computed<MemoryPromptCorrection[]>(() => activeWorld.value?.memoryConfig.promptCorrections ?? []);

const importanceLabels: Record<string, string> = { S: "S 不可丢失", A: "A 长期", B: "B 按需", C: "C 可压缩" };

const batchEmbedding = ref(false);
const embeddingProgress = ref<BatchEmbeddingProgress | null>(null);
let embeddingAbortController: AbortController | null = null;

const pendingEmbeddingsCount = computed(() => {
  if (!activeConfig.value) return 0;
  const modelName = modelNameForTask(activeConfig.value, "embedding");
  return allMemories.value.filter(
    (m) => m.embeddingModelName !== modelName || !Array.isArray(m.embedding) || m.embedding.length === 0,
  ).length;
});

async function runBatchEmbedding(): Promise<void> {
  if (!activeConfig.value || allMemories.value.length === 0 || batchEmbedding.value) return;
  batchEmbedding.value = true;
  embeddingAbortController = new AbortController();
  embeddingProgress.value = null;
  try {
    const result = await batchEmbedMemories({
      memories: allMemories.value,
      config: activeConfig.value,
      signal: embeddingAbortController.signal,
      onProgress: (p) => {
        embeddingProgress.value = p;
      },
    });
    await memoryService.load(activeWorldId.value, activeTimelineId.value);
    allMemories.value = memoryService.allMemories();
    if (result.errors.length > 0) {
      showError(`向量补算部分失败: 成功 ${result.succeeded} 条，失败 ${result.failed} 条`);
    } else {
      showSuccess(`向量补算完成: 成功补算 ${result.succeeded} 条记忆`);
    }
  } catch (err) {
    showError(`向量补算异常: ${(err as Error).message}`);
  } finally {
    batchEmbedding.value = false;
    embeddingAbortController = null;
  }
}

function cancelBatchEmbedding(): void {
  embeddingAbortController?.abort();
}

onBeforeUnmount(() => {
  embeddingAbortController?.abort();
});


function conflictIdOf(report: RequestLog, conflict: NarrativeConflictDiagnostic, index: number): string {
  return conflict.id ?? `${report.id}:${index}`;
}

function reflectionFor(report: RequestLog, conflictId: string) {
  return report.diagnostics?.narrativeConflictReflections?.find((item) => item.conflictId === conflictId);
}

async function loadSelectedWorld(worldId: string, timelineId = mainTimelineId(worldId)): Promise<void> {
  const selected = worldStore.worlds.find((item) => item.id === worldId);
  if (!selected) return;
  activeWorldId.value = selected.id;
  activeTimelineId.value = timelineId;
  loading.value = true;
  try {
    const meta = await getTimeline(timelineId);
    if (meta && meta.worldId !== selected.id) throw new Error("所选时间线不属于此世界");
    if (!meta && timelineId !== mainTimelineId(selected.id)) throw new Error("所选时间线不存在");
    const runtime = await GameRuntime.load(selected.id, timelineId);
    if (runtime) {
      activeTimelineId.value = runtime.timelineId;
      await memoryService.load(selected.id, runtime.timelineId);
      allMemories.value = memoryService.allMemories();
      loaded.value = true;
    } else {
      allMemories.value = [];
      loaded.value = false;
    }
    activeConfig.value = await resolveAiConfigForWorld(selected.id);
    await refreshParseFailureReports();
    await refreshCorrectionState();
  } catch (error) {
    showError(`记忆加载失败：${(error as Error).message}`);
  } finally {
    loading.value = false;
  }
}

onMounted(async () => {
  await worldStore.loadWorlds();
  const routeWorldId = typeof route.params.worldId === "string" ? route.params.worldId : undefined;
  const world = worldStore.worlds.find(item => item.id === routeWorldId) ?? worldStore.worlds[0];
  if (world) await loadSelectedWorld(world.id, routeWorldId === world.id ? routeTimeline(route, world.id) : mainTimelineId(world.id));
});

async function refreshCorrectionState(): Promise<void> {
  if (!activeTimelineId.value) {
    contextCorrections.value = [];
    return;
  }
  const meta = await getTimeline(activeTimelineId.value);
  contextCorrections.value = meta?.contextCorrections ?? [];
}

async function saveMemorySetting(key: "maintenanceSensitivity" | "contextLength" | "errorCorrectionMode", value: string): Promise<void> {
  const current = activeWorld.value;
  if (!current) return;
  const next = deepClone(current);
  if (key === "errorCorrectionMode") {
    if (value !== "reflection" && value !== "context") return;
    next.memoryConfig.errorCorrectionMode = value;
  } else {
    if (value !== "low" && value !== "medium" && value !== "high") return;
    next.memoryConfig[key] = value;
  }
  try {
    await worldStore.saveWorld(next);
    showSuccess("本世界记忆设置已保存");
  } catch (error) {
    showError(`设置保存失败：${(error as Error).message}`);
  }
}

async function clearPromptCorrection(correctionId: string): Promise<void> {
  if (!activeWorldId.value) return;
  await removeWorldPromptCorrection(activeWorldId.value, correctionId);
  await worldStore.loadWorlds();
  showSuccess("已删除提示词修正规则");
}

async function clearAllPromptCorrections(): Promise<void> {
  if (!activeWorldId.value) return;
  await clearWorldPromptCorrections(activeWorldId.value);
  await worldStore.loadWorlds();
  showSuccess("已清空本世界提示词修正规则");
}

async function clearContextCorrection(correctionId: string): Promise<void> {
  if (!activeTimelineId.value) return;
  await clearOneTimelineContextCorrection(activeTimelineId.value, correctionId);
  await refreshCorrectionState();
  showSuccess("已删除上下文纠错记录");
}

async function clearAllContextCorrections(): Promise<void> {
  if (!activeTimelineId.value) return;
  await clearTimelineContextCorrections(activeTimelineId.value);
  await refreshCorrectionState();
  showSuccess("已清空本时间线纠错记录");
}

async function onWorldChange(event: Event): Promise<void> {
  const selectedId = (event.target as HTMLSelectElement).value;
  if (selectedId) await loadSelectedWorld(selectedId);
}

const effectivePreset = computed(() => activeWorld.value
  ? resolveMemoryPreset(activeWorld.value.memoryConfig, activeConfig.value?.modelProfile.contextWindow)
  : null);

async function runSearch(): Promise<void> {
  const world = worldStore.worlds.find((item) => item.id === activeWorldId.value);
  if (!world) return;
  const runtime = await GameRuntime.load(world.id, activeTimelineId.value || mainTimelineId(world.id));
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
    currentWorldTime: state.worldTime,
    topK: 20,
  });
  hits.value = result.hits;
  excluded.value = result.excluded;
}

async function refreshParseFailureReports(): Promise<void> {
  if (!activeWorldId.value) return;
  const logs = await getAllRequestLogs();
  parseFailureReports.value = logs
    .filter((log) => log.worldId === activeWorldId.value && log.channel === "memory" && log.diagnostics)
    .filter((log) => /解析失败|校验失败|结构校验失败|字段校验/u.test(log.diagnostics?.localParse ?? ""))
    .sort((a, b) => b.createdAt - a.createdAt);
  narrativeConflictReports.value = logs
    .filter((log) => log.worldId === activeWorldId.value && log.timelineId === activeTimelineId.value && log.channel === "memory")
    .filter((log) => (log.diagnostics?.narrativeConflicts?.length ?? 0) > 0)
    .sort((a, b) => b.createdAt - a.createdAt);
  worldValidationReports.value = logs
    .filter((log) => log.worldId === activeWorldId.value && log.timelineId === activeTimelineId.value && log.channel === "world-validation")
    .sort((a, b) => b.createdAt - a.createdAt);
}

async function runIntegrity(): Promise<void> {
  const world = worldStore.worlds.find((item) => item.id === activeWorldId.value);
  if (!world) return;
  const runtime = await GameRuntime.load(world.id, activeTimelineId.value || mainTimelineId(world.id));
  if (!runtime) return;
  const events = await new EventStore(world.id, runtime.timelineId).loadAll();
  const report = runIntegrityCheck(runtime.getState(), events, memoryService.allMemories());
  integrityProblems.value = report.problems.map((p) => `[${p.severity}] ${p.code}: ${p.detail}`);
  integrityChecked.value = true;
}

async function runAiManagement(): Promise<void> {
  if (!activeWorldId.value || !activeTimelineId.value || managing.value) return;
  managing.value = true;
  let config = activeConfig.value;
  let runtime: GameRuntime | null = null;
  try {
    config = config ?? await resolveAiConfigForWorld(activeWorldId.value);
    if (!config) throw new Error("尚未配置 AI 模型，请先到 AI 设置添加可用配置。");
    activeConfig.value = config;
    const events = await new EventStore(activeWorldId.value, activeTimelineId.value).loadAll();
    const timeline = await getTimeline(activeTimelineId.value);
    const result = await manageMemoriesWithAi({
      worldId: activeWorldId.value,
      timelineId: activeTimelineId.value,
      config,
      events,
      promptCorrections: activeWorld.value?.memoryConfig.promptCorrections ?? [],
      contextCorrections: timeline?.contextCorrections ?? [],
    });
    if (result.processed > 0) await clearTimelineContextCorrections(activeTimelineId.value, "memory");
    await refreshCorrectionState();
    await refreshParseFailureReports();
    await memoryService.load(activeWorldId.value, activeTimelineId.value);
    allMemories.value = memoryService.allMemories();
    selectedMemoryId.value = selectedMemoryId.value && allMemories.value.some((memory) => memory.id === selectedMemoryId.value)
      ? selectedMemoryId.value
      : null;
    runtime = await GameRuntime.load(activeWorldId.value, activeTimelineId.value);
    if (runtime) {
      const report = runIntegrityCheck(runtime.getState(), events, allMemories.value);
      integrityProblems.value = report.problems.map((p) => `[${p.severity}] ${p.code}: ${p.detail}`);
      integrityChecked.value = true;
    }
    const unresolved = result.disputedWithoutEvidence;
    showSuccess(`AI 整理完成：更新 ${result.updated} 条，修复来源 ${result.repairedReferences} 处，恢复 ${result.restoredSuperseded} 条；纳入叙述冲突反思 ${result.narrativeConflictsReviewed} 条；${unresolved ? `${unresolved} 条缺少证据，已标为存疑` : `跳过 ${result.skipped} 条无法安全更新的记忆`}`);
  } catch (error) {
    await refreshParseFailureReports();
    if (config && activeWorld.value && activeTimelineId.value) {
      const aiError = error as Error;
      await handleRuntimeFailures({
        worldId: activeWorld.value.id,
        timelineId: activeTimelineId.value,
        mode: activeWorld.value.memoryConfig.errorCorrectionMode ?? "reflection",
        config,
        issues: [{ scope: "memory", channel: "manual-memory-maintenance", summary: aiError.message }],
        state: runtime?.getState(),
      });
      await refreshCorrectionState();
    }
    showError((error as Error).message);
  } finally {
    managing.value = false;
  }
}
</script>

<template>
  <div class="memory-view">
    <header class="page-header">
      <h1><Brain :size="22" /> 记忆检索</h1>
      <p class="hint">第三层结构化长期记忆。事件历史永不破坏性压缩；摘要仅为检索辅助。S 级事实不会因摘要丢失。</p>
      <div class="memory-actions">
        <select class="select world-select" aria-label="选择世界" :value="activeWorldId" @change="onWorldChange">
          <option v-for="world in worldStore.worlds" :key="world.id" :value="world.id">{{ world.name }}</option>
        </select>
        <span class="automation-state" :class="{ enabled: activeConfig?.memoryAutoManagement }"><Sparkles :size="14" /> 定期维护{{ activeConfig?.memoryAutoManagement ? "已开启" : "已关闭" }}</span>
        <RouterLink to="/settings/ai" class="btn btn-sm">AI 设置</RouterLink>
        <button
          class="btn btn-sm"
          :disabled="!loaded || batchEmbedding || !activeConfig || pendingEmbeddingsCount === 0"
          :title="pendingEmbeddingsCount > 0 ? `有 ${pendingEmbeddingsCount} 条记忆待补算或需更新向量` : '所有记忆向量已与当前模型对齐'"
          @click="runBatchEmbedding"
        >
          <Brain :size="14" /> {{ batchEmbedding ? `向量补算中 (${embeddingProgress?.processed ?? 0}/${embeddingProgress?.total ?? 0})` : `向量补算 (${pendingEmbeddingsCount})` }}
        </button>
        <button v-if="batchEmbedding" class="btn btn-ghost btn-sm" @click="cancelBatchEmbedding">取消补算</button>
        <button class="btn btn-primary btn-sm" :disabled="!loaded || managing || !activeConfig" :title="activeConfig ? 'AI 整理记忆标签和检索等级，并修复可验证的完整性问题' : '请先配置可用 AI 模型'" @click="runAiManagement"><Sparkles :size="14" /> {{ managing ? "AI 整理与修复中…" : "AI 整理并修复" }}</button>
      </div>
    </header>

    <section v-if="batchEmbedding && embeddingProgress" class="panel">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: var(--space-2);">
        <strong>正在批量补算记忆向量</strong>
        <span class="hint">批次 {{ embeddingProgress.currentBatch }}/{{ embeddingProgress.totalBatches }}（已处理 {{ embeddingProgress.processed }}/{{ embeddingProgress.total }}）</span>
      </div>
      <div class="stat-track">
        <div class="stat-fill" :style="{ width: Math.round((embeddingProgress.processed / (embeddingProgress.total || 1)) * 100) + '%' }"></div>
      </div>
    </section>

    <section v-if="activeWorld" class="panel memory-settings">
      <header><div><h2><Brain :size="16" /> 本世界记忆维护</h2><p class="hint">定期维护由 AI 设置中的总开关控制；失败纠错始终按下方模式执行。</p></div></header>
      <div class="settings-grid">
        <label class="field">
          <span class="label">维护灵敏度</span>
          <select class="select" :value="activeWorld.memoryConfig.maintenanceSensitivity ?? 'medium'" @change="saveMemorySetting('maintenanceSensitivity', ($event.target as HTMLSelectElement).value)">
            <option value="low">低 · 每 10 回合维护</option><option value="medium">中 · 每 5 回合维护</option><option value="high">高 · 每回合维护</option>
          </select>
        </label>
        <label class="field">
          <span class="label">上下文长度</span>
          <select class="select" :value="activeWorld.memoryConfig.contextLength ?? 'medium'" @change="saveMemorySetting('contextLength', ($event.target as HTMLSelectElement).value)">
            <option value="low">低 · 2 回合 / 约 6 条记忆</option><option value="medium">中 · 5 回合 / 12 条记忆</option><option value="high">高 · 10 回合 / 约 20 条记忆</option>
          </select>
          <span class="hint">当前预算 {{ effectivePreset?.maxContextTokens.toLocaleString() }} tokens；按世界上限的 50% / 75% / 100% 计算，并受模型窗口限制。</span>
        </label>
        <label class="field">
          <span class="label">失败纠错方式</span>
          <select class="select" :value="activeWorld.memoryConfig.errorCorrectionMode ?? 'reflection'" @change="saveMemorySetting('errorCorrectionMode', ($event.target as HTMLSelectElement).value)">
            <option value="reflection">反思 · 即时复盘并保存提示词修正规则</option><option value="context">上下文纠错 · 错误随提示保留到成功生成</option>
          </select>
        </label>
      </div>
    </section>

    <section v-if="activeWorld" class="panel correction-list">
      <header>
        <div><h2><Sparkles :size="16" /> 持久提示词修正规则</h2><p class="hint">反思 Agent 生成的规则仅作为提示，不会写入世界事实；本世界的时间线共用，可逐条删除。</p></div>
        <button v-if="promptCorrections.length" class="btn btn-sm" @click="clearAllPromptCorrections">全部清除</button>
      </header>
      <p v-if="!promptCorrections.length" class="hint">暂无持久修正规则。</p>
      <article v-for="correction in promptCorrections" :key="correction.id" class="correction-row">
        <div><strong>{{ correction.scope === 'memory' ? '记忆管理' : '游戏生成' }}</strong><p>{{ correction.instruction }}</p><small>{{ formatDateTime(correction.createdAt) }} · 来源 {{ correction.issueId }}</small></div>
        <button class="btn btn-sm btn-ghost" :aria-label="`删除修正规则 ${correction.id}`" @click="clearPromptCorrection(correction.id)"><Trash2 :size="14" /> 删除</button>
      </article>
    </section>

    <section v-if="contextCorrections.length" class="panel correction-list">
      <header>
        <div><h2><Info :size="16" /> 待注入上下文的失败记录</h2><p class="hint">记录会送入对应 AI 通道；生成通过校验后自动清除，也可手动移除。</p></div>
        <button class="btn btn-sm" @click="clearAllContextCorrections">全部清除</button>
      </header>
      <article v-for="correction in contextCorrections" :key="correction.id" class="correction-row">
        <div><strong>{{ correction.scope === 'memory' ? '记忆管理' : '游戏生成' }}</strong><p>{{ correction.summary }}</p><small>{{ formatDateTime(correction.createdAt) }}<template v-if="correction.turnId"> · 回合 {{ correction.turnId }}</template></small></div>
        <button class="btn btn-sm btn-ghost" :aria-label="`删除纠错记录 ${correction.id}`" @click="clearContextCorrection(correction.id)"><Trash2 :size="14" /> 删除</button>
      </article>
    </section>

    <section class="panel stats-bar">
      <span class="stat"><strong>{{ indexSize }}</strong> 条记忆</span>
      <span class="stat">索引版本 <strong>v{{ indexVersion }}</strong></span>
      <span class="stat">当前世界 <strong>{{ activeWorld?.name ?? "—" }}</strong></span>
      <span class="stat hint">索引随事件提交更新；完整性修复只接受现存事件引用，不改写事件史</span>
    </section>

    <section class="memory-library panel" aria-labelledby="memory-library-title">
      <header><div><h2 id="memory-library-title"><Eye :size="16" /> 全部记忆</h2><p class="hint">点选任意条目查看完整内容、来源与属性。</p></div><span class="count-badge">{{ allMemories.length }} 条</span></header>
      <p v-if="!loaded" class="hint">{{ loading ? "正在读取记忆…" : "先创建一个世界并开始冒险。" }}</p>
      <div v-else-if="allMemories.length" class="memory-list">
        <button v-for="memory in sortedMemories" :key="memory.id" class="memory-row" :class="{ selected: selectedMemoryId === memory.id }" @click="selectedMemoryId = selectedMemoryId === memory.id ? null : memory.id">
          <span class="memory-row-level" :class="`level-${memory.importanceLevel.toLowerCase()}`">{{ memory.importanceLevel }}</span>
          <span class="memory-row-main"><strong>{{ memory.category }} · {{ memory.content }}</strong><small>{{ memory.subjectIds.join(", ") || "无主体" }} · {{ formatDateTime(memory.createdAt) }}</small></span>
          <span class="chip" :class="memory.status === 'active' ? 'chip-success' : 'chip-warning'">{{ memory.status }}</span>
        </button>
      </div>
      <p v-else class="empty-memory hint">还没有结构化记忆，随着冒险推进会自动从事件中生成。</p>
    </section>

    <section v-if="selectedMemory" class="memory-detail panel" aria-labelledby="memory-detail-title">
      <header><div><span class="eyebrow">MEMORY RECORD</span><h2 id="memory-detail-title">{{ selectedMemory.category }} · {{ selectedMemory.importanceLevel }} 级</h2></div><button class="btn btn-sm" @click="selectedMemoryId = null">关闭详情</button></header>
      <p class="detail-content">{{ selectedMemory.content }}</p>
      <dl class="detail-grid">
        <div><dt>事实类型</dt><dd>{{ selectedMemory.factKind }}</dd></div><div><dt>状态</dt><dd>{{ selectedMemory.status }}</dd></div>
        <div><dt>重要性</dt><dd>{{ selectedMemory.importance.toFixed(2) }}</dd></div><div><dt>可信度</dt><dd>{{ selectedMemory.confidence.toFixed(2) }}</dd></div>
        <div><dt>有效起始</dt><dd>{{ selectedMemory.validFrom }}</dd></div><div><dt>有效结束</dt><dd>{{ selectedMemory.validUntil ?? "仍有效" }}</dd></div>
        <div><dt>记录时间</dt><dd>{{ formatDateTime(selectedMemory.createdAt) }}</dd></div><div><dt>最近访问</dt><dd>{{ selectedMemory.lastAccessedAt ? formatDateTime(selectedMemory.lastAccessedAt) : "未记录" }}</dd></div>
        <div class="detail-wide"><dt><Tag :size="13" /> 标签</dt><dd>{{ selectedMemory.tags.join("、") || "无" }}</dd></div>
        <div><dt>主体 ID</dt><dd>{{ selectedMemory.subjectIds.join("、") || "无" }}</dd></div><div><dt>关联实体 ID</dt><dd>{{ selectedMemory.relatedEntityIds.join("、") || "无" }}</dd></div>
        <div class="detail-wide"><dt><Link2 :size="13" /> 来源事件（{{ selectedMemory.sourceEventIds.length }}）</dt><dd><code v-for="id in selectedMemory.sourceEventIds" :key="id">{{ id }}</code><span v-if="!selectedMemory.sourceEventIds.length">无来源</span></dd></div>
        <div v-if="selectedMemory.supersededBy" class="detail-wide"><dt>取代者</dt><dd>{{ selectedMemory.supersededBy }}</dd></div>
      </dl>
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
      <p class="hint">AI 只会自动修复有真实事件依据的记忆来源、重复来源与无取代者的记忆状态。事件链、任务和物品状态仍只报告问题，不交给模型改写。</p>
      <ul>
        <li v-for="problem in integrityProblems" :key="problem">{{ problem }}</li>
      </ul>
    </section>
    <section v-else-if="integrityChecked && loaded" class="hint">完整性检查未发现问题。</section>

    <section class="parse-report panel" aria-labelledby="parse-report-title">
      <header><div><h2 id="parse-report-title"><Info :size="16" /> AI 记忆管理解析失败报告</h2><p class="hint">单独复盘模型调用、本地 JSON 解析和字段校验失败。失败记录保存在本机。</p></div><span class="count-badge">{{ parseFailureReports.length }} 条</span></header>
      <p v-if="!parseFailureReports.length" class="hint">当前世界没有已记录的记忆管理解析失败。</p>
      <article v-for="report in parseFailureReports" :key="report.id" class="parse-report-row">
        <div class="parse-report-head"><strong>{{ report.errorType ?? (report.status === "success" ? "本地校验失败" : report.status) }}</strong><span>{{ formatDateTime(report.createdAt) }} · {{ report.modelName }}</span></div>
        <p class="parse-cause">{{ report.diagnostics?.localParse || report.errorMessageSanitized || "未记录本地解析结果" }}</p>
        <p v-if="report.errorMessageSanitized" class="hint">请求错误：{{ report.errorMessageSanitized }}</p>
        <details v-if="report.diagnostics?.responseText" class="parse-trace"><summary>模型原始响应</summary><pre>{{ report.diagnostics.responseText }}</pre></details>
        <details v-if="report.diagnostics?.prompt.length" class="parse-trace"><summary>触发该结果的实际提示词</summary><pre v-for="(message, index) in report.diagnostics.prompt" :key="index"><strong>{{ message.role }}</strong>{{ message.content }}</pre></details>
      </article>
    </section>

    <section v-if="narrativeConflictReports.length" class="conflict-reflections panel" aria-labelledby="conflict-reflections-title">
      <header><div><h2 id="conflict-reflections-title"><ShieldCheck :size="16" /> AI 记忆反思：叙述冲突</h2><p class="hint">把叙述与当时权威状态不一致的本地检查结果交给 AI 对照记忆；冲突文本只作诊断，不会成为世界事实。</p></div><span class="count-badge">{{ narrativeConflictReports.length }} 次整理</span></header>
      <article v-for="report in narrativeConflictReports" :key="report.id" class="conflict-reflection-row">
        <div class="parse-report-head"><strong>{{ report.modelName }}</strong><span>{{ formatDateTime(report.createdAt) }} · {{ report.diagnostics?.narrativeConflicts?.length ?? 0 }} 项冲突</span></div>
        <ul>
          <li v-for="(conflict, index) in report.diagnostics?.narrativeConflicts ?? []" :key="conflictIdOf(report, conflict, index)">
            <strong>{{ conflict.kind }}</strong> · {{ conflict.detail }}
            <p v-if="reflectionFor(report, conflictIdOf(report, conflict, index))" class="conflict-assessment">
              AI 反思：{{ reflectionFor(report, conflictIdOf(report, conflict, index))?.assessment }}
            </p>
            <span v-else class="hint">本次整理没有返回对应反思。</span>
          </li>
        </ul>
      </article>
    </section>

    <section v-if="worldValidationReports.length" class="conflict-reflections panel" aria-labelledby="world-validation-title">
      <header><div><h2 id="world-validation-title"><ShieldCheck :size="16" /> 独立世界事实校验</h2><p class="hint">校验 Agent 只读取本轮行动、生成结果与当前权威状态；硬冲突需要证据，未知内容不会自动拦截。</p></div><span class="count-badge">{{ worldValidationReports.length }} 次校验</span></header>
      <article v-for="report in worldValidationReports" :key="report.id" class="conflict-reflection-row">
        <div class="parse-report-head"><strong>{{ report.status === 'success' ? report.modelName : (report.errorType ?? report.status) }}</strong><span>{{ formatDateTime(report.createdAt) }}</span></div>
        <p v-if="report.status !== 'success'" class="parse-cause">{{ report.errorMessageSanitized ?? report.diagnostics?.localParse }}</p>
        <ul v-if="report.diagnostics?.worldValidationFindings?.length">
          <li v-for="(finding, index) in report.diagnostics.worldValidationFindings" :key="`${report.id}:${index}`">
            <strong>{{ finding.severity === 'hard' ? '硬冲突' : '未证实' }} · {{ finding.kind }}</strong> · {{ finding.detail }}
            <p class="conflict-assessment">依据：{{ finding.evidence || "无直接依据" }}<template v-if="finding.correction"> · 建议：{{ finding.correction }}</template></p>
          </li>
        </ul>
        <p v-else-if="report.status === 'success'" class="hint">未发现需要报告的问题。</p>
      </article>
    </section>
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

.page-header { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 4px var(--space-4); }
.page-header h1,.page-header > .hint { grid-column: 1; }
.memory-actions { grid-column: 2; grid-row: 1 / span 2; display: flex; align-items: center; justify-content: flex-end; gap: var(--space-2); flex-wrap: wrap; }
.automation-state { display: inline-flex; align-items: center; gap: 5px; color: var(--text-muted); font-size: 10px; }.automation-state.enabled { color: var(--success); }
.world-select { max-width: 180px; }
.memory-settings,.correction-list { padding: var(--space-5); }
.memory-settings > header,.correction-list > header { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--space-3); margin-bottom: var(--space-3); }
.memory-settings h2,.correction-list h2 { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-lg); }
.settings-grid { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: var(--space-4); }
.settings-grid .field { display: grid; align-content: start; gap: 6px; }
.correction-row { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--space-4); padding: 10px 0; border-top: 1px solid var(--border-subtle); }
.correction-row p { margin: 4px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.correction-row small { color: var(--text-muted); font-size: 10px; }
.eyebrow { color: var(--text-muted); font-size: 9px; font-weight: 700; letter-spacing: .14em; }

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

.memory-library,.memory-detail { padding: var(--space-5); }
.memory-library > header,.memory-detail > header { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--space-3); margin-bottom: var(--space-3); }
.memory-library h2,.memory-detail h2 { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-lg); }
.memory-library header p { margin: 4px 0 0; font-size: var(--text-xs); }
.count-badge { color: var(--accent); font: 600 var(--text-sm) var(--font-mono); }
.memory-list { display: grid; gap: 4px; max-height: 400px; overflow: auto; }
.memory-row { min-width: 0; display: grid; grid-template-columns: 30px minmax(0,1fr) auto; align-items: center; gap: var(--space-3); padding: 9px; color: var(--text-primary); text-align: left; background: transparent; border: 1px solid transparent; border-radius: var(--radius-sm); cursor: pointer; }
.memory-row:hover,.memory-row.selected { background: var(--bg-hover); border-color: var(--border-subtle); }
.memory-row-level { width: 26px; height: 26px; display: grid; place-items: center; border-radius: 50%; color: var(--accent); background: var(--accent-dim); font: 700 11px var(--font-mono); }.level-s { color: var(--danger); background: var(--danger-dim); }.level-a { color: var(--warning); background: var(--warning-dim); }
.memory-row-main { min-width: 0; display: grid; gap: 3px; }.memory-row-main strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }.memory-row-main small { color: var(--text-muted); font-size: 10px; }.empty-memory { padding: var(--space-4) 0; }
.detail-content { padding: var(--space-4); margin: 0; border-left: 2px solid var(--accent); background: var(--bg-inset); white-space: pre-wrap; line-height: 1.65; font-size: var(--text-sm); }
.detail-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 8px; margin: 0; }.detail-grid > div { min-width: 0; padding: 9px; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); }.detail-grid dt { display: flex; align-items: center; gap: 5px; color: var(--text-muted); font-size: 10px; }.detail-grid dd { margin: 4px 0 0; color: var(--text-primary); font-size: 11px; overflow-wrap: anywhere; }.detail-wide { grid-column: 1 / -1; }.detail-grid code { display: inline-block; margin: 2px 6px 2px 0; color: var(--accent); font: 10px var(--font-mono); }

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

.integrity > .hint { font-size: var(--text-xs); }
.conflict-reflections { padding: var(--space-4); }
.conflict-reflections > header { display: flex; justify-content: space-between; gap: var(--space-3); align-items: start; }
.conflict-reflections h2 { display: flex; align-items: center; gap: 7px; margin: 0 0 4px; font-size: var(--text-lg); }
.conflict-reflection-row { border-top: 1px solid var(--border); margin-top: var(--space-3); padding-top: var(--space-3); }
.conflict-reflection-row ul { display: grid; gap: var(--space-2); padding-left: 1.25rem; }
.conflict-assessment { margin: 4px 0 0; color: var(--text-muted); font-size: var(--text-sm); }
.parse-report { padding: var(--space-5); }.parse-report > header { display: flex; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }.parse-report h2 { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-lg); }.parse-report header p { margin: 4px 0 var(--space-3); font-size: var(--text-xs); }.parse-report-row { display: grid; gap: 6px; padding: var(--space-3) 0; border-top: 1px solid var(--border-subtle); }.parse-report-head { display: flex; justify-content: space-between; gap: var(--space-3); color: var(--text-muted); font-size: 10px; }.parse-report-head strong { color: var(--danger); }.parse-cause { margin: 0; color: var(--text-primary); font-size: var(--text-sm); white-space: pre-wrap; overflow-wrap: anywhere; }.parse-report-row > .hint { margin: 0; font-size: var(--text-xs); }.parse-trace { border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); overflow: hidden; }.parse-trace summary { padding: 7px 9px; background: var(--bg-inset); color: var(--text-secondary); font-size: 10px; cursor: pointer; }.parse-trace pre { max-height: 260px; overflow: auto; margin: 0; padding: 9px; border-top: 1px solid var(--border-subtle); color: var(--text-secondary); white-space: pre-wrap; overflow-wrap: anywhere; font: 10px/1.5 var(--font-mono); }
@media (max-width: 760px) { .page-header { grid-template-columns: 1fr; }.memory-actions { grid-column: 1; grid-row: auto; justify-content: flex-start; }.settings-grid { grid-template-columns: 1fr; }.correction-row { flex-direction: column; }.memory-row { grid-template-columns: 28px minmax(0,1fr); }.memory-row > .chip { grid-column: 2; justify-self: start; }.detail-grid { grid-template-columns: 1fr; }.detail-wide { grid-column: 1; } }
</style>
