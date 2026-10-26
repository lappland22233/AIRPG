<script setup lang="ts">
/** 本世界用量浮窗：摘要常驻，悬停/聚焦展开，高级指标与调用诊断可直接查看。 */
import { computed, ref } from "vue";
import { Activity, ChevronDown, RefreshCw, X } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { USAGE_SCAN_NOTE } from "@/modules/ai/usage-service";
import { formatDateTime } from "@/utils/format";

const game = useGameStore();
const pinned = ref(false);
const hovered = ref(false);
const refreshing = ref(false);
const selectedCallId = ref<string | null>(null);
const callFilter = ref<"all" | "error" | "timeout" | "aborted" | "success">("all");

const usage = computed(() => game.usage);
const expanded = computed(() => pinned.value || hovered.value);
const totalTokens = computed(() => (usage.value?.promptTokens ?? 0) + (usage.value?.completionTokens ?? 0));
const selectedCall = computed(() => usage.value?.recent.find((row) => row.id === selectedCallId.value) ?? null);
const visibleCalls = computed(() => usage.value?.recent.filter((row) => callFilter.value === "all" || row.status === callFilter.value) ?? []);

function percent(value: number | null | undefined): string {
  return value === null || value === undefined ? "未知" : `${(value * 100).toFixed(1)}%`;
}

function duration(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "未知";
  return value >= 1000 ? `${(value / 1000).toFixed(2)} 秒` : `${Math.round(value)} 毫秒`;
}

function tokensPerSecond(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "未知" : `${value.toFixed(1)} token/s`;
}

async function refresh(): Promise<void> {
  refreshing.value = true;
  try {
    await game.refreshUsage();
  } finally {
    refreshing.value = false;
  }
}

function selectCall(id: string): void {
  selectedCallId.value = id;
  pinned.value = true;
}

function close(): void {
  pinned.value = false;
  selectedCallId.value = null;
}

const statusLabel: Record<string, string> = {
  success: "成功",
  error: "失败",
  aborted: "已取消",
  timeout: "超时",
};
</script>

<template>
  <section
    class="usage-float"
    :class="{ expanded, pinned }"
    aria-label="本世界 AI 用量与调用记录"
    @mouseenter="hovered = true"
    @mouseleave="hovered = false"
    @focusin="hovered = true"
    @focusout="hovered = false"
  >
    <button class="usage-trigger panel" :aria-expanded="expanded" aria-controls="usage-details" title="悬停或点击查看本世界 AI 用量与调用诊断" @click="pinned = !pinned">
      <Activity :size="15" />
      <span>AI 用量</span>
      <strong>{{ totalTokens.toLocaleString() }}</strong>
      <small>token</small>
      <ChevronDown :size="13" class="trigger-chevron" />
    </button>

    <div v-if="expanded" id="usage-details" class="usage-details panel" role="region" aria-label="本世界详细 AI 用量">
      <header class="usage-head">
        <div><span class="eyebrow">WORLD USAGE</span><h2>本世界 AI 用量</h2><p class="hint">涵盖本世界各分支与世界生成调用</p></div>
        <div class="usage-tools">
          <button class="btn btn-ghost btn-icon btn-sm" :disabled="refreshing" aria-label="刷新用量" title="刷新用量" @click="refresh"><RefreshCw :size="14" /></button>
          <button class="btn btn-ghost btn-icon btn-sm" aria-label="关闭用量详情" @click="close"><X :size="15" /></button>
        </div>
      </header>

      <p v-if="!usage || usage.requests === 0" class="empty-usage hint">本世界还没有 AI 调用记录。</p>
      <template v-else>
        <div class="metric-grid" aria-label="本世界用量指标">
          <div class="metric"><span>调用 / 成功</span><strong>{{ usage.requests }} <small>/ {{ usage.success }}</small></strong><em>失败 {{ usage.failed }} · 取消 {{ usage.aborted }}</em></div>
          <div class="metric"><span>输入 / 输出</span><strong>{{ usage.promptTokens.toLocaleString() }} <small>/ {{ usage.completionTokens.toLocaleString() }}</small></strong><em>合计 {{ totalTokens.toLocaleString() }} token</em></div>
          <div class="metric"><span>缓存读取 / 写入</span><strong>{{ usage.providerReportsCache ? usage.cachedReadTokens.toLocaleString() : "未知" }} <small>/ {{ usage.providerReportsCache ? usage.cachedWriteTokens.toLocaleString() : "未知" }}</small></strong><em>读取率 {{ percent(usage.cacheHitRate) }} · 写入率 {{ percent(usage.cacheWriteRate) }}</em></div>
          <div class="metric"><span>本次页面查询 / 提示词缓存</span><strong>{{ percent(usage.localQueryCacheHitRate) }} <small>/ {{ percent(usage.localPrefixCacheHitRate) }}</small></strong><em>供应商缓存统计覆盖 {{ percent(usage.cacheReportingCoverage) }} · 用量覆盖 {{ percent(usage.usageReportingCoverage) }}</em></div>
          <div v-if="usage.agentTurns.length" class="metric"><span>Agent 回合 / 平均请求数</span><strong>{{ usage.agentTurns.length }} <small>/ {{ (usage.agentTurns.reduce((sum, turn) => sum + turn.requests, 0) / usage.agentTurns.length).toFixed(1) }}</small></strong><em>平均回合耗时 {{ duration(usage.agentTurns.reduce((sum, turn) => sum + turn.elapsedMs, 0) / usage.agentTurns.length) }}</em></div>
          <div class="metric"><span>平均响应速度</span><strong>{{ tokensPerSecond(usage.averageTokensPerSecond) }}</strong><em>仅统计有供应商 token 数的流式响应</em></div>
          <div class="metric"><span>平均首 token / 总耗时</span><strong>{{ duration(usage.averageTimeToFirstTokenMs) }}</strong><em>平均总耗时 {{ duration(usage.averageDurationMs) }}</em></div>
        </div>

        <section class="calls-section" aria-labelledby="calls-title">
          <header class="calls-head"><div><h3 id="calls-title">最近调用 · {{ visibleCalls.length }}</h3><span class="hint">显示最近最多 50 条；{{ USAGE_SCAN_NOTE }}<template v-if="usage.truncated"> 更早记录未纳入本次扫描。</template></span></div><label class="call-filter">状态<select v-model="callFilter" aria-label="筛选调用状态"><option value="all">全部</option><option value="error">失败</option><option value="timeout">超时</option><option value="aborted">取消</option><option value="success">成功</option></select></label></header>
          <ul class="call-list">
            <li v-for="row in visibleCalls" :key="row.id">
              <button class="call-row" :class="{ selected: selectedCallId === row.id }" @click="selectCall(row.id)">
                <span class="call-status" :class="row.status">{{ statusLabel[row.status] ?? row.status }}</span>
                <span class="call-main"><strong>{{ row.modelName }}</strong><small v-if="row.agentRunId">Agent 第 {{ row.agentStep }} 次请求 · {{ row.agentProtocol }}</small><small>{{ row.timelineId === "world-gen" ? "世界生成" : `分支 ${row.timelineId.slice(0, 8)}` }} · {{ formatDateTime(row.at) }}</small><small v-if="row.errorMessageSanitized || row.errorType" class="call-error">{{ row.errorType }}<template v-if="row.errorMessageSanitized"> · {{ row.errorMessageSanitized }}</template></small></span>
                <span class="call-result"><strong>{{ ((row.usage.promptTokens ?? 0) + (row.usage.completionTokens ?? 0)).toLocaleString() }} tokens</strong><small>{{ duration(row.durationMs) }}<template v-if="row.tokensPerSecond !== undefined"> · {{ tokensPerSecond(row.tokensPerSecond) }}</template></small></span>
              </button>
            </li>
          </ul>
          <p v-if="visibleCalls.length === 0" class="hint">{{ usage.recent.length ? "没有符合此状态的调用。" : "最近调用尚未刷新。" }}</p>
        </section>

        <section v-if="selectedCall" class="diagnostic-section" aria-labelledby="diagnostic-title">
          <header class="diagnostic-head"><div><span class="eyebrow">REQUEST DIAGNOSTICS</span><h3 id="diagnostic-title">调用诊断 · {{ statusLabel[selectedCall.status] ?? selectedCall.status }}</h3></div><button class="btn btn-ghost btn-sm" @click="selectedCallId = null">收起诊断</button></header>
          <div class="diagnostic-metrics">
            <span>总耗时 <strong>{{ duration(selectedCall.durationMs) }}</strong></span>
            <span>首 token <strong>{{ duration(selectedCall.timeToFirstTokenMs) }}</strong></span>
            <span>生成速度 <strong>{{ tokensPerSecond(selectedCall.tokensPerSecond) }}</strong></span>
            <span>缓存读/写 <strong>{{ selectedCall.usage.cachedReadTokens ?? "未知" }} / {{ selectedCall.usage.cachedWriteTokens ?? "未知" }}</strong></span>
          </div>
          <p v-if="selectedCall.errorMessageSanitized || selectedCall.errorType" class="error-summary"><strong>{{ selectedCall.errorType || "调用失败" }}</strong><span>{{ selectedCall.errorMessageSanitized || "未提供可展示的错误摘要" }}</span></p>
          <template v-if="selectedCall.diagnostics">
            <p class="parse-summary"><strong>本地解析与校验</strong><span>{{ selectedCall.diagnostics.localParse }}</span></p>
            <details class="trace-block" open>
              <summary>实际提示词（{{ selectedCall.diagnostics.prompt.length }} 条消息）</summary>
              <article v-for="(message, index) in selectedCall.diagnostics.prompt" :key="`${message.role}-${index}`" class="trace-message">
                <strong>{{ message.role === "system" ? "系统" : message.role === "assistant" ? "助手历史" : "用户 / 上下文" }}</strong>
                <pre>{{ message.content }}</pre>
              </article>
            </details>
            <details class="trace-block" open>
              <summary>模型原始响应</summary>
              <pre>{{ selectedCall.diagnostics.responseText || "没有收到响应文本" }}</pre>
            </details>
            <p v-if="selectedCall.diagnostics.truncated" class="hint trace-note">为控制本地存储空间，提示词或响应已按长度上限截断。</p>
          </template>
          <p v-else class="hint trace-note">这条旧记录没有保存提示词和响应快照。新调用会在本地保留有限长度的诊断信息。</p>
        </section>
      </template>
      <footer class="usage-footer"><span>诊断快照仅保存在此浏览器的本地数据库。</span><span>缺少供应商缓存字段或流式指标时显示“未知”。</span></footer>
    </div>
  </section>
</template>

<style scoped>
.usage-float { position: fixed; z-index: calc(var(--z-toast) - 1); right: 18px; bottom: calc(var(--statusbar-h) + 14px); display: flex; flex-direction: column; align-items: flex-end; gap: 8px; }
.usage-trigger { display: inline-flex; align-items: center; gap: 7px; padding: 8px 11px; color: var(--text-primary); cursor: pointer; box-shadow: var(--shadow-pop); font-size: 12px; }
.usage-trigger > svg:first-child { color: var(--accent); }.usage-trigger strong { font-family: var(--font-mono); }.usage-trigger small { color: var(--text-muted); font-size: 10px; }.trigger-chevron { color: var(--text-muted); transition: transform var(--transition-fast); }.expanded .trigger-chevron { transform: rotate(180deg); }
.usage-details { display: flex; flex-direction: column; gap: 12px; width: min(590px, calc(100vw - 28px)); max-height: min(78vh, 720px); overflow: auto; padding: 16px; box-shadow: var(--shadow-pop); }
.usage-head, .calls-head, .diagnostic-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }.usage-head h2 { font-size: 16px; margin-top: 3px; }.usage-head p { margin: 3px 0 0; font-size: 11px; }.eyebrow { color: var(--text-muted); font-size: 9px; font-weight: 700; letter-spacing: .14em; }.usage-tools { display: flex; gap: 4px; }
.metric-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 7px; }.metric { min-width: 0; display: grid; gap: 3px; padding: 9px 10px; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); background: var(--bg-inset); }.metric > span { color: var(--text-muted); font-size: 10px; }.metric strong { font-size: 14px; font-family: var(--font-mono); }.metric strong small { color: var(--text-secondary); font-size: 11px; }.metric em { color: var(--text-secondary); font-size: 10px; font-style: normal; }
.calls-section, .diagnostic-section { display: grid; gap: 8px; padding-top: 10px; border-top: 1px solid var(--border-subtle); }.calls-head { align-items: center; }.calls-head h3, .diagnostic-head h3 { font-size: 13px; }.calls-head .hint { display: block; margin-top: 3px; font-size: 10px; }.call-filter { display: flex; align-items: center; gap: 5px; color: var(--text-muted); font-size: 10px; white-space: nowrap; }.call-filter select { padding: 4px 7px; color: var(--text-primary); background: var(--bg-inset); border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); font-size: 10px; }.call-list { display: grid; gap: 4px; max-height: 174px; overflow: auto; list-style: none; margin: 0; padding: 0; }.call-row { width: 100%; display: grid; grid-template-columns: 47px minmax(0, 1fr) auto; gap: 8px; align-items: center; padding: 7px 8px; text-align: left; color: var(--text-primary); background: transparent; border: 1px solid transparent; border-radius: var(--radius-sm); cursor: pointer; }.call-row:hover, .call-row.selected { border-color: var(--border-accent); background: var(--bg-hover); }.call-status { font-size: 10px; color: var(--success); }.call-status.error, .call-status.timeout { color: var(--danger); }.call-status.aborted { color: var(--warning); }.call-main, .call-result { min-width: 0; display: grid; gap: 2px; }.call-main strong, .call-result strong { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; }.call-main small, .call-result small { color: var(--text-muted); font-size: 9px; }.call-main .call-error { color: var(--danger); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }.call-result { text-align: right; }
.diagnostic-head { align-items: center; }.diagnostic-head h3 { margin-top: 3px; }.diagnostic-metrics { display: flex; flex-wrap: wrap; gap: 6px 12px; padding: 8px; border-radius: var(--radius-sm); background: var(--bg-inset); }.diagnostic-metrics span { color: var(--text-muted); font-size: 10px; }.diagnostic-metrics strong { color: var(--text-primary); }.error-summary { display: grid; gap: 4px; padding: 9px; margin: 0; border-left: 2px solid var(--danger); background: var(--danger-dim, var(--bg-inset)); font-size: 11px; }.error-summary span { line-height: 1.55; overflow-wrap: anywhere; }.parse-summary { display: grid; gap: 4px; padding: 9px; margin: 0; border-left: 2px solid var(--accent); background: var(--accent-dim); font-size: 11px; }.parse-summary span { line-height: 1.55; overflow-wrap: anywhere; }.trace-block { border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); overflow: hidden; }.trace-block summary { cursor: pointer; padding: 8px 10px; color: var(--text-secondary); font-size: 11px; background: var(--bg-inset); }.trace-block > pre, .trace-message pre { max-height: 240px; overflow: auto; margin: 0; padding: 10px; white-space: pre-wrap; overflow-wrap: anywhere; font: 10px/1.55 var(--font-mono); color: var(--text-secondary); }.trace-message + .trace-message { border-top: 1px solid var(--border-subtle); }.trace-message strong { display: block; padding: 7px 10px 0; font-size: 10px; color: var(--accent); }.trace-note { margin: 0; font-size: 10px; }.usage-footer { display: grid; gap: 2px; padding-top: 7px; border-top: 1px solid var(--border-subtle); color: var(--text-muted); font-size: 9px; }.empty-usage { margin: 0; font-size: 12px; }
@media (max-width: 860px) { .usage-float { right: 10px; bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + 10px); }.usage-details { max-height: min(73vh, 650px); }.metric-grid { gap: 5px; }.metric { padding: 7px; } }
@media (max-width: 420px) { .usage-details { padding: 12px; }.call-row { grid-template-columns: 42px minmax(0, 1fr); }.call-result { grid-column: 2; text-align: left; }.calls-head { flex-direction: column; gap: 3px; }.calls-head .hint { text-align: left; } }
</style>
