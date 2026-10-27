<script setup lang="ts">
import { computed, reactive, useId, watchEffect } from "vue";
import { Backpack, Coins } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import type { LootDrop } from "@/types/loot";

const game = useGameStore();
const { showError } = useToast();
const prefix = useId();
const collapsed = reactive<Record<string, boolean>>({});
const selectedItems = reactive<Record<string, string[]>>({});
const selectedCurrencies = reactive<Record<string, string[]>>({});
const busy = computed(() => game.submitting || game.generating || game.inCombat);
const elsewhere = computed(() => game.pendingLoot.filter((drop) =>
  drop.recipientId === game.player?.id && drop.locationId !== game.player?.locationId,
));
watchEffect(() => {
  for (const drop of game.currentLocationLoot) {
    selectedItems[drop.id] ??= [];
    selectedCurrencies[drop.id] ??= [];
  }
});

function itemName(itemId: string): string {
  return game.world?.items.find((item) => item.id === itemId)?.name ?? itemId;
}
function currencyName(id: string): string {
  return game.world?.currencies.find((currency) => currency.id === id)?.name ?? id;
}
function sourceName(drop: LootDrop): string {
  return game.characters.find((character) => character.id === drop.sourceNpcId)?.name ?? "战斗奖励";
}
async function claim(drop: LootDrop, all: boolean): Promise<void> {
  const result = await game.resolveLoot({
    dropId: drop.id,
    kind: "claim",
    all,
    itemIds: all ? undefined : selectedItems[drop.id] ?? [],
    currencyIds: all ? undefined : selectedCurrencies[drop.id] ?? [],
  });
  if (!result.ok) showError(result.error ?? "领取失败");
  else {
    selectedItems[drop.id] = [];
    selectedCurrencies[drop.id] = [];
  }
}
async function discard(drop: LootDrop): Promise<void> {
  if (!window.confirm(`确定放弃「${sourceName(drop)}」剩余的全部战利品？此操作无法撤销。`)) return;
  const result = await game.resolveLoot({ dropId: drop.id, kind: "discard" });
  if (!result.ok) showError(result.error ?? "放弃失败");
}
</script>

<template>
  <section v-if="game.currentLocationLoot.length || elsewhere.length" class="loot-panel" aria-label="待领取战利品">
    <h2><Backpack :size="17" /> 待领取战利品</h2>
    <p v-if="game.currentLocationLoot.length" class="hint">奖励留在当前地点。稍后领取或离开不会丢失，领取不消耗回合。</p>
    <article v-for="drop in game.currentLocationLoot" :key="drop.id" class="loot-drop">
      <header class="loot-heading">
        <h3>{{ sourceName(drop) }}</h3>
        <button class="btn btn-ghost btn-sm" :aria-expanded="!collapsed[drop.id]" :aria-controls="`${prefix}-${drop.id}`" @click="collapsed[drop.id] = !collapsed[drop.id]">{{ collapsed[drop.id] ? '展开领取' : '稍后领取' }}</button>
      </header>
      <div v-show="!collapsed[drop.id]" :id="`${prefix}-${drop.id}`" class="loot-body">
        <template v-if="drop.mode === 'manual'">
          <fieldset>
            <legend>选择要领取的物品与货币</legend>
            <label v-for="item in drop.items" :key="item.id" class="loot-row"><input v-model="selectedItems[drop.id]" type="checkbox" :value="item.id" :disabled="busy" />{{ itemName(item.itemId) }} ×{{ item.quantity }}</label>
            <label v-for="(amount, id) in drop.currencies" :key="id" class="loot-row"><input v-model="selectedCurrencies[drop.id]" type="checkbox" :value="id" :disabled="busy" /><Coins :size="13" />{{ currencyName(String(id)) }} {{ amount }}</label>
          </fieldset>
        </template>
        <ul v-else class="loot-list">
          <li v-for="item in drop.items" :key="item.id">{{ itemName(item.itemId) }} ×{{ item.quantity }}</li>
          <li v-for="(amount, id) in drop.currencies" :key="id">{{ currencyName(String(id)) }} {{ amount }}</li>
        </ul>
        <div class="loot-actions">
          <button v-if="drop.mode === 'manual'" class="btn btn-primary btn-sm" :disabled="busy || !(selectedItems[drop.id]?.length || selectedCurrencies[drop.id]?.length)" @click="claim(drop, false)">领取所选</button>
          <button class="btn btn-sm" :disabled="busy" @click="claim(drop, true)">全部领取</button>
          <button class="btn btn-ghost btn-sm" :disabled="busy" @click="discard(drop)">放弃剩余</button>
        </div>
        <p v-if="game.inCombat" class="hint">战斗结束后可以领取。</p>
      </div>
    </article>
    <p v-for="drop in elsewhere" :key="drop.id" class="hint">还有一包战利品留在{{ game.world?.locations.find((location) => location.id === drop.locationId)?.name ?? '其他地点' }}。</p>
  </section>
</template>

<style scoped>
.loot-panel{display:grid;gap:12px}.loot-panel h2,.loot-heading{display:flex;align-items:center;gap:8px}.loot-panel h2{font-size:var(--text-lg)}.loot-heading{justify-content:space-between}.loot-heading h3{font-size:var(--text-sm)}.loot-drop{padding:14px;border:1px solid var(--border-subtle);border-radius:10px;background:var(--bg-inset)}.loot-body{display:grid;gap:12px;margin-top:10px}.loot-row{display:flex;align-items:center;gap:8px;padding:6px 0;font-size:var(--text-sm)}.loot-list{padding-left:20px;font-size:var(--text-sm)}.loot-actions{display:flex;flex-wrap:wrap;gap:8px}fieldset{border:0;padding:0;margin:0}legend{font-size:var(--text-xs);color:var(--text-muted);margin-bottom:6px}
</style>
