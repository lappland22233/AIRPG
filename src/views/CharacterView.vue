<script setup lang="ts">
import { computed, onMounted } from "vue";
import { useRoute } from "vue-router";
import { User, Heart, Sparkles, Zap, Shield, Activity } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import { useToast } from "@/app/composables/useToast";
import SkillPanel from "@/components/game/SkillPanel.vue";

const route = useRoute();
const game = useGameStore();
const { showError } = useToast();
const worldId = computed(() => route.params.worldId as string);

onMounted(() => game.ensureGame(worldId.value, routeTimeline(route, worldId.value)));

const attributes = computed(() =>
  (game.world?.attributeDefinitions ?? []).map((def) => ({
    def,
    final: game.player?.finalAttributes[def.id] ?? def.defaultValue,
    base: game.player?.baseAttributes[def.id] ?? def.defaultValue,
  })),
);

const equipment = computed(() =>
  Object.entries(game.player?.equipment ?? {})
    .filter(([, id]) => !!id)
    .map(([slot, instanceId]) => {
      const item = game.getRuntime()?.getState().itemInstances.get(instanceId!);
      return { slot, instanceId, name: game.world?.items.find((def) => def.id === item?.itemId)?.name ?? item?.itemId ?? "未知装备" };
    }),
);
async function unequip(slot: string): Promise<void> {
  const result = await game.submitAction("unequip", { slot });
  if (!result.ok) showError(result.error ?? "卸下装备失败");
}
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><User :size="22" /> 角色状态</h1>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status" aria-live="polite">{{ game.error ?? "正在加载…" }}</div>

    <template v-else-if="game.player">
      <section class="panel" role="region" aria-label="角色基本生存状态">
        <div class="vitals">
          <span :aria-label="`生命值：${game.player.hp} / ${game.player.maxHp}`">
            <Heart :size="14" aria-hidden="true" /> {{ game.player.hp }}/{{ game.player.maxHp }}
          </span>
          <span :aria-label="`魔法值：${game.player.mp} / ${game.player.maxMp}`">
            <Sparkles :size="14" aria-hidden="true" /> {{ game.player.mp }}/{{ game.player.maxMp }}
          </span>
          <span :aria-label="`精力值：${game.player.stamina} / ${game.player.maxStamina}`">
            <Zap :size="14" aria-hidden="true" /> {{ game.player.stamina }}/{{ game.player.maxStamina }}
          </span>
          <span :aria-label="`等级：${game.player.level} 级，经验值：${game.player.experience}`">
            <Shield :size="14" aria-hidden="true" /> Lv{{ game.player.level }} · EXP {{ game.player.experience }}
          </span>
        </div>
      </section>

      <section class="panel" role="region" aria-label="角色属性数值">
        <h2>属性</h2>
        <table class="attr-table" aria-label="角色基础与最终属性列表">
          <caption class="sr-only">角色基础与最终属性列表</caption>
          <thead>
            <tr>
              <th scope="col">属性</th>
              <th scope="col">基础</th>
              <th scope="col">最终</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in attributes" :key="a.def.id">
              <td>{{ a.def.name }}（{{ a.def.abbreviation }}）</td>
              <td>{{ a.base }}</td>
              <td><strong>{{ a.final }}</strong></td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="panel" role="region" aria-label="已穿戴装备列表">
        <h2>装备</h2>
        <ul class="plain-list" aria-label="已穿戴装备槽位与名称">
          <li v-for="e in equipment" :key="e.slot">
            {{ e.slot }}：{{ e.name }}
            <button
              class="btn btn-sm"
              :disabled="game.submitting"
              :aria-label="`卸下槽位 ${e.slot} 装备 ${e.name}`"
              @click="unequip(e.slot)"
            >
              卸下
            </button>
          </li>
          <li v-if="equipment.length === 0" class="hint">未装备任何物品</li>
        </ul>
      </section>

      <section class="panel" role="region" aria-label="状态效果">
        <h2><Activity :size="16" aria-hidden="true" /> 状态效果</h2>
        <ul class="plain-list" aria-label="生效中的增益或减益效果">
          <li v-for="(effect, i) in game.player.statusEffects" :key="i">
            {{ effect.effectId }}
            <span v-if="effect.remainingTurns !== undefined" class="hint">（剩余 {{ effect.remainingTurns }} 回合）</span>
          </li>
          <li v-if="game.player.statusEffects.length === 0" class="hint">无</li>
        </ul>
      </section>

      <section class="panel" role="region" aria-label="技能列表"><SkillPanel /></section>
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
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.vitals {
  display: flex;
  gap: var(--space-5);
  flex-wrap: wrap;
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}

.vitals span {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.attr-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.attr-table th,
.attr-table td {
  text-align: left;
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.plain-list {
  margin: 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}
</style>
