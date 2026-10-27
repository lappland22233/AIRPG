<script setup lang="ts">
import { computed } from "vue";
import { MapPin, ScrollText, Sparkles, Target, Users } from "@lucide/vue";
import type { CharacterState } from "@/types/character";
import type { GuidanceGoal } from "@/types/guidance";
import type { WorldDefinition } from "@/types/world";

const props = defineProps<{
  goal: GuidanceGoal | null;
  worldId: string;
  world: WorldDefinition | null;
  characters: CharacterState[];
}>();

const kindLabel = computed(() => {
  switch (props.goal?.kind) {
    case "ending":
      return "结局";
    case "wrap_up":
      return "即将完成";
    case "explore":
      return "探索";
    default:
      return "当前目标";
  }
});

const chipClass = computed(() => {
  switch (props.goal?.kind) {
    case "ending":
      return "chip-warning";
    case "explore":
      return "chip-info";
    case "wrap_up":
      return "chip-success";
    default:
      return props.goal?.questType === "main" ? "chip-accent" : props.goal?.questType === "weekly" ? "chip-info" : "chip";
  }
});

const progressPct = computed(() => Math.round((props.goal?.progress ?? 0) * 100));

const targetLocationName = computed(() => {
  const id = props.goal?.targetLocationId;
  if (!id) return null;
  return props.world?.locations.find((l) => l.id === id)?.name ?? null;
});

const targetCharacterName = computed(() => {
  const id = props.goal?.targetCharacterId;
  if (!id) return null;
  return props.characters.find((c) => c.id === id)?.name ?? null;
});
</script>

<template>
  <section class="goal-card">
    <header class="goal-head">
      <span class="chip" :class="chipClass">{{ kindLabel }}</span>
      <strong v-if="goal?.questTitle">{{ goal.questTitle }}</strong>
      <strong v-else>{{ goal?.summary ?? "暂无目标" }}</strong>
    </header>

    <template v-if="goal && goal.kind !== 'explore' && goal.kind !== 'ending'">
      <p v-if="goal.stageTitle" class="stage-title">
        <ScrollText :size="13" /> {{ goal.stageTitle }}
      </p>
      <p v-if="goal.objective" class="objective">
        <Target :size="13" /> {{ goal.objective.description }}
      </p>
      <div v-if="goal.objective" class="progress">
        <div class="stat-track"><div class="stat-fill" :style="{ width: progressPct + '%' }"></div></div>
        <span class="hint">{{ goal.objective.current }}/{{ goal.objective.required }}</span>
      </div>
    </template>

    <p class="detail">{{ goal?.detail }}</p>
    <p v-if="goal?.deadlineLabel" class="detail" role="status">{{ goal.deadlineLabel }}</p>

    <p v-if="targetLocationName || targetCharacterName" class="targets">
      <RouterLink v-if="targetLocationName" :to="`/game/${worldId}/map`" class="target-link">
        <MapPin :size="12" /> {{ targetLocationName }}
      </RouterLink>
      <RouterLink v-if="targetCharacterName" :to="`/game/${worldId}/relationships`" class="target-link">
        <Users :size="12" /> {{ targetCharacterName }}
      </RouterLink>
    </p>

    <p class="foot">
      <RouterLink v-if="goal?.kind === 'ending'" :to="`/saves`" class="hint">查看存档（回档 / 分支）→</RouterLink>
      <RouterLink v-else :to="`/game/${worldId}/quests`" class="hint">查看全部任务 →</RouterLink>
    </p>
  </section>
</template>

<style scoped>
.goal-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border-accent);
  border-left-width: 2px;
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
  margin-bottom: var(--space-3);
}

.goal-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}

.goal-head strong {
  font-size: var(--text-sm);
  color: var(--accent);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.stage-title,
.objective {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin: 0;
  font-size: var(--text-sm);
}

.stage-title {
  color: var(--text-secondary);
}

.objective {
  color: var(--text-primary);
}

.progress {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.progress .stat-track {
  flex: 1;
}

.detail {
  margin: 0;
  font-size: var(--text-xs);
  color: var(--text-secondary);
  line-height: var(--leading-relaxed);
}

.targets {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin: 0;
}

.target-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: var(--text-xs);
  color: var(--accent);
  text-decoration: none;
}

.target-link:hover {
  text-decoration: underline;
}

.foot {
  margin: 0;
}

.foot a {
  font-size: var(--text-xs);
  text-decoration: none;
}

.foot a:hover {
  text-decoration: underline;
}
</style>
