<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Sparkles, Square, RotateCw } from "@lucide/vue";
import type { CharacterState, NarrativeEntry, DialogueLine, AiActionChoice } from "@/types";
import { ENGINE_CONSTANTS } from "@/config/engine-constants";

const props = defineProps<{
  entries: NarrativeEntry[];
  characters: CharacterState[];
  generationPreview?: { narration: string; dialogue: DialogueLine[]; suggestedChoices: AiActionChoice[] } | null;
  generating?: boolean;
  submitting?: boolean;
  canRetry?: boolean;
  aiEnabled?: boolean;
  revision?: number;
  roleplay?: boolean;
}>();

const emit = defineEmits<{
  (e: "select-choice", action: { actionType: string; parameters: Record<string, unknown>; targetIds: string[] }): void;
  (e: "retry"): void;
  (e: "stop"): void;
}>();

const streamRef = ref<HTMLElement | null>(null);

function scrollStreamToBottom(): void {
  const el = streamRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

watch(
  () => [props.entries.length, props.revision] as const,
  async () => {
    const el = streamRef.value;
    const follow = !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    await nextTick();
    if (follow && streamRef.value === el) scrollStreamToBottom();
  },
);

watch(streamRef, async (el) => {
  if (!el) return;
  await nextTick();
  if (streamRef.value === el) scrollStreamToBottom();
});

function speakerName(characterId: string): string {
  return props.characters.find((c) => c.id === characterId)?.name ?? "某人";
}

const STREAM_PAGE_SIZE = ENGINE_CONSTANTS.STREAM_PAGE_SIZE;
const historyWindowSize = ref(STREAM_PAGE_SIZE);
const showAllHistory = ref(false);

const displayedTimelineEntries = computed(() => {
  if (showAllHistory.value || props.entries.length <= historyWindowSize.value) {
    return props.entries;
  }
  return props.entries.slice(-historyWindowSize.value);
});

const hasHiddenTimelineEntries = computed(() => {
  return historyGrouping.value === "timeline" && !showAllHistory.value && props.entries.length > historyWindowSize.value;
});

function loadMoreHistory(step = 40): void {
  historyWindowSize.value += step;
}

// F4: IntersectionObserver auto-loads earlier history when the user scrolls near the top.
const sentinelRef = ref<HTMLElement | null>(null);
let observer: IntersectionObserver | null = null;

function setupObserver(el: HTMLElement | null): void {
  observer?.disconnect();
  observer = null;
  const stream = streamRef.value;
  if (!el || !stream) return;
  observer = new IntersectionObserver(
    ([entry]) => {
      if (entry.isIntersecting && !showAllHistory.value && props.entries.length > historyWindowSize.value) {
        loadMoreHistory(40);
      }
    },
    { root: stream, rootMargin: "200px 0px 0px 0px" },
  );
  observer.observe(el);
}

watch([sentinelRef, streamRef], ([el]) => {
  setupObserver(el);
}, { flush: "post" });

onMounted(() => {
  setupObserver(sentinelRef.value);
});

onBeforeUnmount(() => {
  observer?.disconnect();
  observer = null;
});

const historyGrouping = ref<"timeline" | "character" | "location">("timeline");

const GROUP_ENTRY_LIMIT = 30;

const streamGroups = computed(() => {
  const mode = historyGrouping.value;
  if (mode === "timeline") {
    return [{ key: "all", label: "全部", entries: displayedTimelineEntries.value, totalCount: props.entries.length, hasMore: false }];
  }
  const map = new Map<string, { label: string; entries: NarrativeEntry[] }>();
  for (const entry of props.entries) {
    let key = "other";
    let label = "未分类";
    if (mode === "character") {
      const charId = entry.dialogue?.[0]?.characterId ?? entry.targetCharacterIds?.[0];
      if (charId) {
        key = charId;
        label = speakerName(charId);
      }
    } else if (mode === "location") {
      key = entry.sceneTitle || "默认地点";
      label = entry.sceneTitle || "当前场景";
    }
    const group = map.get(key) ?? { label, entries: [] };
    group.entries.push(entry);
    map.set(key, group);
  }
  return Array.from(map.entries()).map(([key, group]) => {
    const totalCount = group.entries.length;
    const hasMore = totalCount > GROUP_ENTRY_LIMIT;
    const entries = hasMore ? group.entries.slice(-GROUP_ENTRY_LIMIT) : group.entries;
    return { key, label: group.label, entries, totalCount, hasMore };
  });
});
</script>

<template>
  <div class="narrative-stream-wrapper" :class="{ 'roleplay-stream': roleplay }">
    <div v-if="!roleplay" class="history-controls" aria-label="历史记录分组">
      <span class="hint">历史显示</span>
      <button class="btn btn-ghost btn-sm" :aria-pressed="historyGrouping === 'timeline'" @click="historyGrouping = 'timeline'">时间线</button>
      <button class="btn btn-ghost btn-sm" :aria-pressed="historyGrouping === 'character'" @click="historyGrouping = 'character'">按人物折叠</button>
      <button class="btn btn-ghost btn-sm" :aria-pressed="historyGrouping === 'location'" @click="historyGrouping = 'location'">按地点折叠</button>
    </div>

    <div ref="streamRef" class="stream" role="region" aria-label="叙事与对白流">
      <div v-if="hasHiddenTimelineEntries" ref="sentinelRef" class="stream-window-banner" role="status">
        <span>已折叠较早历史（当前显示最新 {{ displayedTimelineEntries.length }} 条，共 {{ entries.length }} 条）</span>
        <div class="window-actions">
          <button class="btn btn-ghost btn-xs" @click="loadMoreHistory(40)">加载更早 40 条</button>
          <button class="btn btn-ghost btn-xs" @click="showAllHistory = true">展开全部</button>
        </div>
      </div>
      <div v-else-if="historyGrouping === 'timeline' && showAllHistory && entries.length > STREAM_PAGE_SIZE" class="stream-window-banner" role="status">
        <span>已展开全部 {{ entries.length }} 条历史记录</span>
        <div class="window-actions">
          <button class="btn btn-ghost btn-xs" @click="showAllHistory = false; historyWindowSize = STREAM_PAGE_SIZE">收起更早历史</button>
        </div>
      </div>

      <template v-for="group in streamGroups" :key="group.key">
        <details v-if="historyGrouping !== 'timeline'" class="history-group" :open="group.key === streamGroups[streamGroups.length - 1]?.key">
          <summary>{{ group.label }} · {{ group.totalCount }} 条记录{{ group.hasMore ? `（仅显示最近 ${group.entries.length} 条）` : "" }}</summary>
          <article v-for="entry in group.entries" :key="entry.id" class="entry">
            <p v-if="entry.sceneTitle" class="scene-title">{{ entry.sceneTitle }}</p>
            <p v-if="entry.playerMessage" class="player-message"><strong>你：</strong>{{ entry.playerMessage }}</p>
            <div v-if="entry.dialogue?.length" class="dialogue">
              <p v-for="(line, i) in entry.dialogue" :key="i" class="dialogue-line">
                <strong class="speaker">{{ speakerName(line.characterId) }}：</strong>
                <span class="line-text">{{ line.text }}</span>
                <span v-if="line.emotion" class="emotion">{{ line.emotion }}</span>
              </p>
            </div>
            <p class="narration">{{ entry.narration }}</p>
            <div v-if="!roleplay && entry.suggestedChoices?.length" class="inline-choices" aria-label="对话后可选行动">
              <button
                v-for="choice in entry.suggestedChoices"
                :key="choice.id"
                class="btn btn-sm"
                :disabled="submitting || generating"
                @click="emit('select-choice', { actionType: choice.actionType, parameters: choice.parameters, targetIds: choice.targetIds })"
              >
                {{ choice.text }}
              </button>
            </div>
          </article>
        </details>
        <template v-else>
          <article v-for="entry in group.entries" :key="entry.id" class="entry">
            <p v-if="entry.sceneTitle" class="scene-title">{{ entry.sceneTitle }}</p>
            <p v-if="entry.playerMessage" class="player-message"><strong>你：</strong>{{ entry.playerMessage }}</p>
            <div v-if="entry.dialogue?.length" class="dialogue">
              <p v-for="(line, i) in entry.dialogue" :key="i" class="dialogue-line">
                <strong class="speaker">{{ speakerName(line.characterId) }}：</strong>
                <span class="line-text">{{ line.text }}</span>
                <span v-if="line.emotion" class="emotion">{{ line.emotion }}</span>
              </p>
            </div>
            <p class="narration">{{ entry.narration }}</p>
            <div v-if="!roleplay && entry.suggestedChoices?.length" class="inline-choices" aria-label="对话后可选行动">
              <button
                v-for="choice in entry.suggestedChoices"
                :key="choice.id"
                class="btn btn-sm"
                :disabled="submitting || generating"
                @click="emit('select-choice', { actionType: choice.actionType, parameters: choice.parameters, targetIds: choice.targetIds })"
              >
                {{ choice.text }}
              </button>
            </div>
          </article>
        </template>
      </template>

      <article v-if="generating && generationPreview" class="entry stream-preview" aria-live="polite">
        <p class="scene-title">本轮处理中 · 已完成内容</p>
        <div v-if="generationPreview.dialogue.length" class="dialogue">
          <p v-for="(line, i) in generationPreview.dialogue" :key="i" class="dialogue-line">
            <strong class="speaker">{{ speakerName(line.characterId) }}：</strong>
            <span class="line-text">{{ line.text }}</span>
            <span v-if="line.emotion" class="emotion">{{ line.emotion }}</span>
          </p>
        </div>
        <p v-if="generationPreview.narration" class="narration">{{ generationPreview.narration }}</p>
        <p v-else class="hint">旁白正在生成…</p>
      </article>

      <slot v-if="entries.length === 0" name="empty">
        <p class="hint">冒险尚未开始。选择右侧的行动开始吧。</p>
      </slot>
    </div>

    <footer v-if="!roleplay" class="stream-actions">
      <button class="btn btn-sm" :disabled="!generating" @click="emit('stop')">
        <Square :size="13" /> 停止
      </button>
      <button class="btn btn-sm" :disabled="submitting || generating || !canRetry" @click="emit('retry')">
        <RotateCw :size="13" /> 重试叙事
      </button>
      <span class="hint">{{ aiEnabled ? "已配置 AI 叙事" : "离线本地叙事（未配置 AI）" }}</span>
    </footer>
  </div>
</template>

<style scoped>
.narrative-stream-wrapper {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
.history-controls {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}
.stream {
  flex: 1;
  overflow-y: auto;
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  background: var(--color-bg-base);
  border-radius: var(--radius-md);
  border: 1px solid var(--color-border);
}
.stream-window-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: var(--space-2) var(--space-3);
  background: var(--color-bg-subtle);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
}
.window-actions {
  display: flex;
  gap: var(--space-2);
}
.entry {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding-bottom: var(--space-3);
  border-bottom: 1px dashed var(--color-border);
  /* F4: Skip rendering for off-screen entries to keep DOM cost low in long sessions */
  content-visibility: auto;
  contain-intrinsic-size: auto 200px;
}
.entry:last-child {
  border-bottom: none;
}
.scene-title {
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-primary);
  text-transform: uppercase;
}
.player-message {
  font-style: italic;
  color: var(--color-text-muted);
}
.dialogue {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.dialogue-line {
  background: var(--color-bg-subtle);
  padding: var(--space-2);
  border-radius: var(--radius-sm);
  border-left: 3px solid var(--color-primary);
}
.speaker {
  color: var(--color-primary);
}
.emotion {
  margin-left: var(--space-2);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
}
.narration {
  line-height: 1.6;
}
.roleplay-stream .player-message,
.roleplay-stream .narration,
.roleplay-stream .line-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.inline-choices {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.stream-preview {
  opacity: 0.85;
  border-left: 3px solid var(--color-accent);
  padding-left: var(--space-3);
}
.stream-actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin-top: var(--space-2);
}
.history-group article {
  content-visibility: auto;
  contain-intrinsic-size: auto 200px;
}
</style>

