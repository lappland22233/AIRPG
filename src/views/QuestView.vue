<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute } from "vue-router";
import { ScrollText } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import { useToast } from "@/app/composables/useToast";
import { useGoalGuidance } from "@/app/composables/useGoalGuidance";
import CurrentGoalCard from "@/components/guidance/CurrentGoalCard.vue";
import { questStageObjectives, questDefinitionOf, sortQuestsForDisplay } from "@/modules/guidance/goal-guidance";
import { formatQuestDeadline } from "@/modules/guidance/quest-deadline";
import type { ObjectiveProgress, QuestState } from "@/types/quests";
import type { QuestStageDefinition } from "@/types/world";

const route = useRoute();
const game = useGameStore();
const { showError } = useToast();

// ===== 交易约定（承诺）：完成后领取约定报酬 =====
const activePromises = computed(() => game.promises.filter((promise) => promise.status === "pending"));

/** 完成条件的人话描述（引擎按此自动判定，无需玩家点领取） */
function describeTrigger(trigger: { kind: string; targetId?: string; required?: number }): string {
  switch (trigger.kind) {
    case "reach":
      return `前往 ${game.world?.locations.find((l) => l.id === trigger.targetId)?.name ?? trigger.targetId}`;
    case "talk":
      return `与 ${npcName(trigger.targetId ?? "")} 交谈`;
    case "kill":
      return `击杀 ${npcName(trigger.targetId ?? "")}`;
    case "collect":
      return `持有 ${itemName(trigger.targetId ?? "")} ×${trigger.required ?? 1}`;
    default:
      return "未知条件";
  }
}

function npcName(id: string): string {
  return game.characters.find((c) => c.id === id)?.name ?? id;
}

function itemName(id: string): string {
  return game.world?.items.find((i) => i.id === id)?.name ?? id;
}

function _unusedFulfill(promiseId: string): void {
  void promiseId;
}

const { goal } = useGoalGuidance();
const worldId = computed(() => route.params.worldId as string);

watch([worldId, () => route.query.timeline], ([id]) => {
  if (id) void game.ensureGame(id, routeTimeline(route, id));
}, { immediate: true });

const grouped = computed(() => {
  const order: Array<{ status: string; label: string }> = [
    { status: "active", label: "进行中" },
    { status: "available", label: "可接受" },
    { status: "completed", label: "已完成" },
    { status: "failed", label: "已失败" },
    { status: "abandoned", label: "已放弃" },
    { status: "locked", label: "未解锁" },
  ];
  return order
    .map((group) => ({
      ...group,
      // 组内排序：主线 > 周任务 > 支线 > 隐藏，同级 updatedAt 降序（sortQuestsForDisplay 返回新数组）
      quests: sortQuestsForDisplay(game.quests.filter((q) => q.status === group.status)),
    }))
    .filter((group) => group.quests.length > 0);
});

// ===== 任务卡片派生（复用 modules/guidance 纯函数） =====

/** 任务定义：周任务不在 world.quests 中，questDefinitionOf 会回退到 q.weeklyDefinition */
function defOf(quest: QuestState) {
  return game.world ? questDefinitionOf(game.world, quest) : undefined;
}

async function acceptQuest(quest: QuestState): Promise<void> {
  const runtime = game.getRuntime();
  const result = await game.submitAction("accept_quest", { questId: quest.id });
  if (runtime !== game.getRuntime()) return;
  if (!result.ok) showError(result.error ?? "无法接受任务");
}

async function acceptAgain(quest: QuestState): Promise<void> {
  const runtime = game.getRuntime();
  const result = await game.submitAction("accept_quest", { questId: quest.id });
  if (runtime !== game.getRuntime()) return;
  if (!result.ok) showError(result.error ?? "无法重新接受任务");
}

/** 完整阶段列表（来自定义，可能为空 → 阶段 chip 只显示当前阶段号） */
function stagesOf(quest: QuestState): QuestStageDefinition[] {
  return defOf(quest)?.stages ?? [];
}

/** 当前阶段目标（按阶段定义顺序，进度取自扁平 objectives 表） */
function currentObjectives(quest: QuestState): ObjectiveProgress[] {
  return questStageObjectives(quest, defOf(quest));
}

/** 阶段进度 0..1：当前阶段 objectives 完成比例 */
function stageProgress(quest: QuestState): number {
  const objs = currentObjectives(quest);
  if (objs.length === 0) return 0;
  return objs.filter((o) => o.completed).length / objs.length;
}

/** 阶段条目样式：当前 / 已过 / 未来 */
function stageClass(quest: QuestState, st: QuestStageDefinition): string {
  if (st.stageIndex === quest.stage) return "stage-current";
  return st.stageIndex < quest.stage ? "stage-done" : "stage-future";
}

/** objective 的 targetId 解析为可跳转的地点/角色（物品等返回 null 不跳转） */
function targetOf(quest: QuestState, o: ObjectiveProgress): { kind: "location" | "character"; name: string } | null {
  const id = o.targetId;
  if (!id) return null;
  const loc = game.world?.locations.find((l) => l.id === id);
  if (loc) return { kind: "location", name: loc.name };
  const ch = game.characters.find((c) => c.id === id);
  if (ch) return { kind: "character", name: ch.name };
  return null;
}
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><ScrollText :size="22" /> 任务日志</h1>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status" aria-live="polite">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <!-- 顶部：当前目标卡（与 GameView 左栏同源，含目标跳转链） -->
      <CurrentGoalCard :goal="goal" :world-id="worldId" :world="game.world" :characters="game.characters" />

      <section v-if="activePromises.length > 0" class="panel" role="region" aria-label="交易约定">
        <h2>交易约定（{{ activePromises.length }}）</h2>
        <p class="hint">协商交易里答应对方的事。完成后按约定领取报酬（金币/物品），报酬由引擎发放。</p>
        <ul class="promise-list" aria-label="待履行的交易约定列表">
          <li v-for="promise in activePromises" :key="promise.id">
            <div>
              <strong>{{ promise.description }}</strong>
              <p class="hint">
                对 {{ npcName(promise.npcId) }}
                <template v-if="promise.rewardGold"> · 预计报酬 {{ promise.rewardGold }} 金币</template>
                <template v-if="(promise.rewardItems ?? []).length > 0">
                  · {{ (promise.rewardItems ?? []).map((i) => `${itemName(i.itemId)}×${i.quantity}`).join("、") }}
                </template>
              </p>
            </div>
            <span class="hint">
              <template v-if="promise.trigger">完成条件：{{ describeTrigger(promise.trigger) }}（达成后自动结算）</template>
              <template v-else>（无完成条件：该承诺不成立）</template>
            </span>
          </li>
        </ul>
      </section>

      <section v-for="group in grouped" :key="group.status" class="panel" role="region" :aria-label="`${group.label}任务`">
        <h2>{{ group.label }}（{{ group.quests.length }}）</h2>
        <article
          v-for="quest in group.quests"
          :key="quest.id"
          class="quest"
          :class="{ 'quest-main': quest.type === 'main' }"
          role="article"
          :aria-label="quest.title"
        >
          <div class="quest-head">
            <strong>{{ quest.title }}</strong>
            <span v-if="quest.type === 'main'" class="chip chip-accent">主线</span>
            <span v-else-if="quest.weekIndex !== undefined" class="chip chip-info">周任务 · 第 {{ quest.weekIndex + 1 }} 周</span>
            <span v-else-if="quest.type === 'weekly'" class="chip chip-info">周任务</span>
            <span v-else class="chip">{{ quest.type }}</span>
            <span v-if="stagesOf(quest).length > 0" class="chip">阶段 {{ quest.stage + 1 }}/{{ stagesOf(quest).length }}</span>
            <span v-else class="chip">阶段 {{ quest.stage + 1 }}</span>
          </div>

          <p v-if="formatQuestDeadline(quest, defOf(quest), game.turnCount)" class="hint quest-deadline" role="status">
            {{ formatQuestDeadline(quest, defOf(quest), game.turnCount) }}
          </p>
          <button
            v-if="quest.status === 'available'"
            class="btn btn-primary btn-sm"
            :disabled="game.submitting || game.generating || game.inCombat"
            :aria-label="`接受任务：${quest.title}`"
            @click="acceptQuest(quest)"
          >
            接受任务
          </button>
          <button
            v-if="quest.status === 'completed' && defOf(quest)?.repeatable"
            class="btn btn-sm"
            :disabled="game.submitting || game.generating || game.inCombat"
            :aria-label="`再次接受任务：${quest.title}`"
            @click="acceptAgain(quest)"
          >
            再次接受
          </button>

          <!-- 进度条：当前阶段 objectives 完成比例 -->
          <div
            v-if="currentObjectives(quest).length > 0"
            class="quest-progress"
            role="progressbar"
            :aria-valuenow="Math.round(stageProgress(quest) * 100)"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-label="`阶段目标进度 ${Math.round(stageProgress(quest) * 100)}%`"
          >
            <div class="stat-track">
              <div class="stat-fill" :style="{ width: Math.round(stageProgress(quest) * 100) + '%' }"></div>
            </div>
            <span class="hint">{{ Math.round(stageProgress(quest) * 100) }}%</span>
          </div>

          <!-- 阶段列表：当前阶段展开 objectives（含目标跳转） -->
          <ol v-if="stagesOf(quest).length > 0" class="stages" aria-label="任务阶段流">
            <li
              v-for="st in stagesOf(quest)"
              :key="st.stageIndex"
              class="stage"
              :class="stageClass(quest, st)"
            >
              <span class="stage-title">{{ st.stageIndex + 1 }}. {{ st.title }}</span>
              <ul v-if="st.stageIndex === quest.stage" class="objectives" aria-label="当前阶段子目标">
                <li v-for="o in currentObjectives(quest)" :key="o.objectiveId" :class="{ done: o.completed }">
                  {{ o.completed ? "✓" : "○" }} {{ o.description }}（{{ o.current }}/{{ o.required }}）
                  <RouterLink
                    v-if="targetOf(quest, o)?.kind === 'location'"
                    :to="`/game/${worldId}/map`"
                    class="target-link"
                    :aria-label="`查看目标地点 ${targetOf(quest, o)?.name}`"
                  >📍 {{ targetOf(quest, o)?.name }}</RouterLink>
                  <RouterLink
                    v-else-if="targetOf(quest, o)?.kind === 'character'"
                    :to="`/game/${worldId}/relationships`"
                    class="target-link"
                    :aria-label="`查看目标角色 ${targetOf(quest, o)?.name}`"
                  >👤 {{ targetOf(quest, o)?.name }}</RouterLink>
                </li>
                <li v-if="currentObjectives(quest).length === 0" class="hint">本阶段无子目标</li>
              </ul>
            </li>
          </ol>

          <!-- 定义无阶段时退回扁平目标表 -->
          <ul v-else class="objectives" aria-label="任务子目标">
            <li v-for="o in quest.objectives" :key="o.objectiveId" :class="{ done: o.completed }">
              {{ o.completed ? "✓" : "○" }} {{ o.description }}（{{ o.current }}/{{ o.required }}）
            </li>
          </ul>
        </article>
      </section>
      <div v-if="grouped.length === 0" class="empty-state panel">该世界没有任务。</div>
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
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.quest {
  padding: var(--space-3);
  border-bottom: 1px solid var(--border-subtle);
}

.quest:last-child {
  border-bottom: none;
}

/* 主线条目：左侧强调线 + 内嵌底色 */
.quest-main {
  border-left: 2px solid var(--accent);
  background: var(--bg-inset);
  padding-left: var(--space-3);
}

.quest-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.quest-progress {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-top: var(--space-2);
}

.quest-progress .stat-track {
  flex: 1;
}

/* 阶段列表 */
.stages {
  margin: var(--space-2) 0 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.stage-current {
  color: var(--accent);
  font-weight: 600;
}

.stage-done {
  color: var(--success);
}

.stage-future {
  color: var(--text-muted);
}

.objectives {
  margin: var(--space-2) 0 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.objectives .done {
  color: var(--success);
}

/* 目标跳转（地点 → 地图；角色 → 关系） */
.target-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: var(--space-2);
  font-size: var(--text-xs);
  color: var(--accent);
  text-decoration: none;
}

.target-link:hover {
  text-decoration: underline;
}
</style>
