<script setup lang="ts">
/**
 * 本局 AI token 消耗面板（游戏页底部，实时可见）。
 *
 * 口径（诚实优先，全部写在面板上）：
 * - 数据源是持久化的请求日志，因此刷新页面/回档/切换时间线后数字一致；
 * - 失败调用也计入「调用次数」（失败时供应商通常也会计费，但可能不返回用量）；
 * - 只做 token 统计，不做费用换算（价格由用户与供应商约定，未配置时不能拿 0 冒充）；
 * - 缓存命中率仅在供应商返回缓存字段时显示，否则显式标注「未知」。
 */

import { computed, ref } from "vue";
import { Activity, ChevronDown, ChevronUp, ExternalLink, RefreshCw } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { USAGE_SCAN_NOTE } from "@/modules/ai/usage-service";
import { formatDateTime } from "@/utils/format";

const game = useGameStore();
const expanded = ref(false);
const refreshing = ref(false);

const usage = computed(() => game.usage);
const cacheRateText = computed(() => {
  const value = usage.value?.cacheHitRate;
  if (value === null || value === undefined) return "未知";
  return `${(value * 100).toFixed(1)}%`;
});

async function refresh(): Promise<void> {
  refreshing.value = true;
  try {
    await game.refreshUsage();
  } finally {
    refreshing.value = false;
  }
}

const statusLabel: Record<string, string> = {
  success: "成功",
  error: "失败",
  aborted: "已取消",
  timeout: "超时",
};
</script>

<template>
  <section class="usage-panel panel" aria-labelledby="usage-title">
    <header class="usage-head">
      <h2 id="usage-title"><Activity :size="15" /> AI token 消耗（本局）</h2>
      <div class="usage-actions">
        <button class="btn btn-sm" :disabled="refreshing" @click="refresh">
          <RefreshCw :size="13" /> {{ refreshing ? "刷新中…" : "刷新" }}
        </button>
        <RouterLink class="btn btn-sm" :to="`/debug`"><ExternalLink :size="13" /> 调用明细</RouterLink>
      </div>
    </header>

    <p v-if="!usage || usage.requests === 0" class="hint">
      本局还没有 AI 调用记录（未配置 AI 时使用本地叙述器；配置后每回合会调用一次）。
    </p>

    <template v-else>
      <div class="usage-grid" role="group" aria-label="AI 用量汇总">
        <div class="usage-cell">
          <span class="hint">调用</span>
          <strong>{{ usage.requests }}</strong>
          <span class="hint">成功 {{ usage.success }} · 失败 {{ usage.failed }}<template v-if="usage.aborted"> · 取消 {{ usage.aborted }}</template></span>
        </div>
        <div class="usage-cell">
          <span class="hint">输入 token</span>
          <strong>{{ usage.promptTokens.toLocaleString() }}</strong>
        </div>
        <div class="usage-cell">
          <span class="hint">输出 token</span>
          <strong>{{ usage.completionTokens.toLocaleString() }}</strong>
        </div>
        <div class="usage-cell">
          <span class="hint">缓存读取</span>
          <strong>{{ usage.providerReportsCache ? usage.cachedReadTokens.toLocaleString() : "未知" }}</strong>
          <span class="hint">命中率 {{ cacheRateText }}</span>
        </div>
        <div class="usage-cell">
          <span class="hint">合计 token</span>
          <strong>{{ (usage.promptTokens + usage.completionTokens).toLocaleString() }}</strong>
        </div>
        <div class="usage-cell">
          <span class="hint">最近一次</span>
          <template v-if="usage.last">
            <strong>{{ usage.last.promptTokens + usage.last.completionTokens }} tokens</strong>
            <span class="hint">
              {{ formatDateTime(usage.last.at) }} · {{ usage.last.modelName }} · {{ usage.last.durationMs }}ms ·
              {{ statusLabel[usage.last.status] ?? usage.last.status }}
              <template v-if="usage.last.errorType">（{{ usage.last.errorType }}）</template>
            </span>
          </template>
          <strong v-else>—</strong>
        </div>
      </div>

      <div v-if="usage.byModel.length > 1" class="usage-models">
        <span class="hint">按模型：</span>
        <span v-for="row in usage.byModel" :key="row.modelName" class="chip">
          {{ row.modelName }} · {{ row.requests }} 次 · {{ (row.promptTokens + row.completionTokens).toLocaleString() }} tokens
        </span>
      </div>

      <button class="btn btn-sm usage-toggle" :aria-expanded="expanded" @click="expanded = !expanded">
        <component :is="expanded ? ChevronUp : ChevronDown" :size="13" />
        {{ expanded ? "收起最近调用" : "展开最近调用明细" }}
      </button>

      <ul v-if="expanded" class="usage-log">
        <li v-for="row in usage.recent" :key="row.id">
          <span class="hint">{{ formatDateTime(row.at) }}</span>
          <span>{{ row.modelName }}</span>
          <span class="chip" :class="row.status === 'success' ? 'chip-success' : 'chip-danger'">
            {{ statusLabel[row.status] ?? row.status }}
          </span>
          <span class="hint">
            入 {{ row.usage.promptTokens ?? 0 }} / 出 {{ row.usage.completionTokens ?? 0 }} /
            缓存 {{ row.usage.cachedReadTokens ?? 0 }} · {{ row.durationMs }}ms<template v-if="row.retryCount"> · 重试 {{ row.retryCount }}</template>
            <template v-if="row.errorType"> · {{ row.errorType }}</template>
          </span>
        </li>
      </ul>

      <p class="hint usage-note">
        {{ USAGE_SCAN_NOTE }}<template v-if="usage.truncated">（已达扫描上限，更早的调用未计入）</template>
      </p>
    </template>
  </section>
</template>

<style scoped>
.usage-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.usage-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.usage-head h2 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  font-size: 14px;
}
.usage-actions {
  display: flex;
  gap: 6px;
}
.usage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
}
.usage-cell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
.usage-cell strong {
  font-size: 16px;
}
.usage-models {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.usage-toggle {
  align-self: flex-start;
}
.usage-log {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.usage-log li {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 12px;
}
.usage-note {
  margin: 0;
}
</style>
