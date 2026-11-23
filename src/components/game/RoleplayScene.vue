<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from "vue";
import { Compass, Send, Square } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { mainTimelineId } from "@/db/repositories/timelines-repository";
import { MAX_ROLEPLAY_MESSAGE_LENGTH } from "@/config/engine-constants";
import NarrativeStream from "@/components/game/NarrativeStream.vue";

const game = useGameStore();
const sceneTimeline = game.timelineId;
const message = ref("");
const error = ref("");
const busy = computed(() => game.submitting || game.generating);

async function send(): Promise<void> {
  const text = message.value.trim();
  if (!text || busy.value) return;
  error.value = "";
  const result = await game.submitRoleplay(text);
  if (result.ok) message.value = "";
  else error.value = result.error ?? "这一轮未能保存，可以重新发送。";
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.isComposing || event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
  event.preventDefault();
  void send();
}

onBeforeUnmount(() => {
  if (game.isRoleplay && game.timelineId === sceneTimeline && game.generating) game.stopGeneration();
});
</script>

<template>
  <section class="roleplay-scene panel" aria-labelledby="roleplay-title">
    <header class="roleplay-header">
      <div>
        <p class="world-name">{{ game.world?.name }}</p>
        <h1 id="roleplay-title">纯角色扮演</h1>
      </div>
      <RouterLink
        v-if="game.worldId"
        class="btn btn-sm"
        :to="{ name: 'game', params: { worldId: game.worldId }, query: { timeline: mainTimelineId(game.worldId) } }"
      >
        <Compass :size="14" /> 前往规则冒险
      </RouterLink>
    </header>

    <NarrativeStream
      roleplay
      :entries="game.entries"
      :characters="game.characters"
      :revision="game.revision"
    >
      <template #empty>
        <div class="opening-scene">
          <h2 v-if="game.playerLocation">{{ game.playerLocation.name }}</h2>
          <p v-if="game.playerLocation?.description">{{ game.playerLocation.description }}</p>
          <p class="hint">写下角色的对白或行动，开启故事。</p>
        </div>
      </template>
    </NarrativeStream>

    <form class="roleplay-form" @submit.prevent="send">
      <label class="field-label" for="roleplay-message">你的对白或行动</label>
      <textarea
        id="roleplay-message"
        v-model="message"
        class="textarea"
        rows="3"
        :maxlength="MAX_ROLEPLAY_MESSAGE_LENGTH"
        :readonly="busy"
        placeholder="我推开门，把湿透的信放在桌上。"
        @keydown="handleKeydown"
      />
      <p v-if="error" class="roleplay-error" role="alert">{{ error }}</p>
      <div class="roleplay-actions">
        <span v-if="busy" class="hint" role="status">正在续写…</span>
        <RouterLink v-else-if="!game.aiEnabled" class="local-mode" :to="{ name: 'settings-ai' }">本地叙事 · 配置 AI</RouterLink>
        <span v-else class="hint">Ctrl / ⌘ + Enter 发送</span>
        <button v-if="game.generating" type="button" class="btn btn-sm" @click="game.stopGeneration()">
          <Square :size="14" /> 停止续写
        </button>
        <button type="submit" class="btn btn-primary btn-sm" :disabled="busy || !message.trim()">
          <Send :size="14" /> 发送
        </button>
      </div>
    </form>
  </section>
</template>

<style scoped>
.roleplay-scene {
  width: min(calc(100% - var(--space-6)), 820px);
  height: calc(100dvh - var(--topbar-h) - var(--statusbar-h) - var(--space-6) - var(--space-3));
  min-height: 380px;
  margin: var(--space-3) auto 0;
  padding: clamp(var(--space-3), 2.5vw, var(--space-6));
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.roleplay-header, .roleplay-actions {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  justify-content: space-between;
}
.roleplay-header > div { min-width: 0; }
.roleplay-header .btn { flex-shrink: 0; }
.world-name { color: var(--text-muted); font-size: var(--text-sm); overflow-wrap: anywhere; }
.roleplay-header h1 { font: 700 var(--text-2xl)/var(--leading-tight) var(--font-serif); }
.opening-scene { display: grid; gap: var(--space-2); color: var(--text-secondary); }
.opening-scene h2 { font: 600 var(--text-lg) var(--font-serif); color: var(--text-primary); }
.opening-scene p { margin: 0; }
.roleplay-form { display: grid; gap: var(--space-2); }
.roleplay-form .textarea { min-height: 72px; max-height: 24dvh; }
.roleplay-actions .btn:first-of-type { margin-left: auto; }
.roleplay-actions .btn { flex-shrink: 0; }
.roleplay-error { margin: 0; font-size: var(--text-sm); color: var(--danger); }
.local-mode { font-size: var(--text-xs); }

@media (max-width: 860px) {
  .roleplay-scene {
    width: calc(100% - var(--space-4));
    height: calc(100dvh - var(--topbar-h) - var(--space-4) - env(safe-area-inset-bottom, 0px));
    margin-top: var(--space-2);
    gap: var(--space-3);
  }
}
</style>
