<script setup lang="ts">
import { computed, watch } from "vue";
import { useRoute } from "vue-router";
import { Backpack, Coins, Hand } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import { useToast } from "@/app/composables/useToast";
import LootPanel from "@/components/game/LootPanel.vue";

const route = useRoute();
const game = useGameStore();
const { showError } = useToast();
const worldId = computed(() => route.params.worldId as string);

watch([worldId, () => route.query.timeline], ([id]) => {
  if (id) void game.ensureGame(id, routeTimeline(route, id));
}, { immediate: true });

const items = computed(() =>
  (game.player?.inventory ?? []).map((slot) => ({
    slot,
    def: game.world?.items.find((i) => i.id === slot.itemId),
  })),
);

const currencies = computed(() =>
  Object.entries(game.player?.currencies ?? {}).map(([id, amount]) => ({
    id,
    amount,
    name: game.world?.currencies.find((c) => c.id === id)?.name ?? id,
  })),
);

async function act(type: string, params: Record<string, unknown>, targetIds: string[] = []): Promise<void> {
  const runtime = game.getRuntime();
  const result = await game.submitAction(type, params, targetIds);
  if (runtime !== game.getRuntime()) return;
  if (!result.ok) showError(result.error ?? "操作失败");
}
</script>

<template>
  <div class="sub-view">
    <header class="page-header">
      <h1><Backpack :size="22" /> 背包与装备</h1>
    </header>

    <div v-if="!game.isReady" class="empty-state" role="status" aria-live="polite">{{ game.error ?? "正在加载…" }}</div>

    <template v-else>
      <section class="panel currencies" role="region" aria-label="持有货币">
        <span v-for="c in currencies" :key="c.id" :aria-label="`${c.name}：${c.amount}`">
          <Coins :size="14" aria-hidden="true" /> {{ c.name }} {{ c.amount }}
        </span>
        <span v-if="currencies.length === 0" class="hint">无货币</span>
      </section>

      <section v-if="game.pendingLoot.length" class="panel"><LootPanel /></section>

      <section class="panel" role="region" aria-label="已穿戴装备">
        <h2>已穿戴装备（{{ game.equippedGear.length }}）</h2>
        <table class="item-table" aria-label="已穿戴装备列表">
          <caption class="sr-only">已穿戴装备列表</caption>
          <thead>
            <tr>
              <th scope="col">槽位</th>
              <th scope="col">名称</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="gear in game.equippedGear" :key="gear.slot">
              <td><span class="chip">{{ gear.slot }}</span></td>
              <td><strong>{{ gear.name }}</strong></td>
              <td class="row-actions">
                <button
                  class="btn btn-sm btn-ghost"
                  :disabled="game.submitting || game.inCombat"
                  :aria-label="`卸下槽位 ${gear.slot} 装备 ${gear.name}`"
                  @click="act('unequip', { slot: gear.slot })"
                >
                  卸下
                </button>
              </td>
            </tr>
            <tr v-if="game.equippedGear.length === 0"><td colspan="3" class="hint">当前未穿戴任何装备</td></tr>
          </tbody>
        </table>
      </section>

      <section class="panel" role="region" aria-label="背包物品">
        <h2>物品（{{ items.length }}）</h2>
        <table class="item-table" aria-label="背包物品列表">
          <caption class="sr-only">背包物品列表</caption>
          <thead>
            <tr>
              <th scope="col">名称</th>
              <th scope="col">数量</th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="entry in items" :key="entry.slot.itemId + (entry.slot.instanceId ?? '')">
              <td>
                {{ entry.def?.name ?? entry.slot.itemId }}
                <span v-if="entry.def?.equipSlot" class="chip">{{ entry.def.equipSlot }}</span>
              </td>
              <td>{{ entry.slot.quantity }}</td>
              <td class="row-actions">
                <button
                  v-if="entry.def?.equipSlot"
                  class="btn btn-sm"
                  :aria-label="`装备 ${entry.def?.name ?? entry.slot.itemId}`"
                  @click="act('equip', { itemId: entry.slot.itemId })"
                >
                  <Hand :size="13" aria-hidden="true" /> 装备
                </button>
                <button
                  v-if="entry.def?.consumable"
                  class="btn btn-sm"
                  :aria-label="`使用 1 个 ${entry.def?.name ?? entry.slot.itemId}`"
                  @click="act('use_item', { itemId: entry.slot.itemId, quantity: 1 })"
                >
                  使用
                </button>
              </td>
            </tr>
            <tr v-if="items.length === 0"><td colspan="3" class="hint">背包为空</td></tr>
          </tbody>
        </table>
      </section>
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

.currencies {
  display: flex;
  gap: var(--space-4);
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}

.currencies span {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.item-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.item-table th,
.item-table td {
  text-align: left;
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.row-actions {
  display: flex;
  gap: var(--space-2);
}
</style>
