<script setup lang="ts">
import { ref } from "vue";
import { Plus, Trash2, Package } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { ItemDefinition, WorldDefinition, RuleEffect } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

const rarityOptions = [
  { value: "common", label: "普通 (common)" },
  { value: "uncommon", label: "优秀 (uncommon)" },
  { value: "rare", label: "稀有 (rare)" },
  { value: "epic", label: "史诗 (epic)" },
  { value: "legendary", label: "传说 (legendary)" },
  { value: "unique", label: "唯一 (unique)" },
] as const;

const slotOptions = [
  { value: "", label: "非装备（不可穿戴）" },
  { value: "main_hand", label: "主手武器 (main_hand)" },
  { value: "off_hand", label: "副手/盾牌 (off_hand)" },
  { value: "head", label: "头部 (head)" },
  { value: "body", label: "身体/胸甲 (body)" },
  { value: "legs", label: "腿部 (legs)" },
  { value: "feet", label: "脚部 (feet)" },
  { value: "accessory", label: "饰品 (accessory)" },
];

function addItem(): void {
  const defaultCurrency = model.value.currencies[0]?.id ?? "gold";
  const item: ItemDefinition = {
    id: uuid(),
    name: "新物品",
    category: "consumable",
    description: "",
    rarity: "common",
    weight: 0.1,
    maxStack: 99,
    buyPrice: 10,
    sellPrice: 5,
    currencyId: defaultCurrency,
    consumable: true,
    tradeable: true,
    droppable: true,
    unique: false,
    useEffects: [],
  };
  if (!model.value.items) model.value.items = [];
  model.value.items.push(item);
}

function removeItem(id: string): void {
  model.value.items = (model.value.items ?? []).filter((i) => i.id !== id);
}

function addEffect(item: ItemDefinition): void {
  if (!item.useEffects) item.useEffects = [];
  item.useEffects.push({ kind: "heal", amount: 20 });
}

function removeEffect(item: ItemDefinition, index: number): void {
  item.useEffects?.splice(index, 1);
}
</script>

<template>
  <section class="items-form" aria-label="物品配置">
    <h2><Package :size="18" /> 物品与装备（{{ (model.items ?? []).length }}）</h2>
    <p class="hint">定义世界中的消耗品、材料、装备和任务道具。装备需指定槽位；消耗品可在冒险中直接使用。</p>

    <div v-if="!model.items || model.items.length === 0" class="empty-hint">
      当前世界暂无物品，点击下方按钮添加。
    </div>

    <article v-for="item in model.items ?? []" :key="item.id" class="item-editor panel">
      <header class="item-header">
        <div class="item-title">
          <input v-model="item.name" class="input item-name-input" placeholder="物品名称" />
          <span class="chip" :class="`rarity-${item.rarity}`">{{ item.rarity }}</span>
          <span v-if="item.equipSlot" class="chip chip-info">{{ item.equipSlot }}</span>
          <span v-else-if="item.consumable" class="chip chip-success">消耗品</span>
        </div>
        <button class="btn btn-ghost btn-icon btn-sm" title="删除物品" @click="removeItem(item.id)">
          <Trash2 :size="15" />
        </button>
      </header>

      <div class="field-grid">
        <label>
          标识 (ID)
          <input v-model="item.id" class="input" placeholder="唯一标识" />
        </label>
        <label>
          分类
          <input v-model="item.category" class="input" placeholder="例如 potion, weapon, armor, quest" />
        </label>
        <label>
          品质
          <select v-model="item.rarity" class="input">
            <option v-for="opt in rarityOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </label>
        <label>
          装备槽位
          <select v-model="item.equipSlot" class="input">
            <option v-for="opt in slotOptions" :key="opt.value" :value="opt.value || undefined">{{ opt.label }}</option>
          </select>
        </label>
      </div>

      <label>
        物品描述
        <textarea v-model="item.description" class="input" rows="2" placeholder="物品背景或用途说明" />
      </label>

      <div class="field-grid">
        <label>
          单重
          <input v-model.number="item.weight" class="input" type="number" min="0" step="0.1" />
        </label>
        <label>
          最大堆叠数
          <input v-model.number="item.maxStack" class="input" type="number" min="1" />
        </label>
        <label>
          买入价格
          <input v-model.number="item.buyPrice" class="input" type="number" min="0" />
        </label>
        <label>
          卖出价格
          <input v-model.number="item.sellPrice" class="input" type="number" min="0" />
        </label>
        <label>
          计价货币
          <select v-model="item.currencyId" class="input">
            <option v-for="cur in model.currencies" :key="cur.id" :value="cur.id">{{ cur.name }} ({{ cur.id }})</option>
          </select>
        </label>
      </div>

      <div class="checkbox-row">
        <label class="check"><input v-model="item.consumable" type="checkbox" /> 允许使用（消耗品）</label>
        <label class="check"><input v-model="item.tradeable" type="checkbox" /> 允许交易</label>
        <label class="check"><input v-model="item.droppable" type="checkbox" /> 允许丢弃</label>
        <label class="check"><input v-model="item.unique" type="checkbox" /> 唯一物品</label>
      </div>

      <div v-if="item.consumable" class="effects-section">
        <div class="effects-header">
          <h4>使用效果（{{ (item.useEffects ?? []).length }}）</h4>
          <button class="btn btn-sm btn-ghost" @click="addEffect(item)"><Plus :size="13" /> 添加效果</button>
        </div>
        <div v-for="(effect, index) in item.useEffects ?? []" :key="index" class="effect-row">
          <select v-model="effect.kind" class="input effect-kind-select">
            <option value="heal">恢复生命 (heal)</option>
            <option value="restoreMp">恢复魔力 (restoreMp)</option>
            <option value="restoreStamina">恢复体力 (restoreStamina)</option>
            <option value="addStatus">附加状态 (addStatus)</option>
          </select>
          <input
            v-if="'amount' in effect"
            v-model="effect.amount"
            class="input effect-amount-input"
            placeholder="效果数值或公式"
          />
          <input
            v-if="effect.kind === 'addStatus'"
            v-model="effect.effectId"
            class="input effect-amount-input"
            placeholder="状态 ID"
          />
          <button class="btn btn-ghost btn-icon btn-sm" title="删除效果" @click="removeEffect(item, index)">
            <Trash2 :size="13" />
          </button>
        </div>
      </div>
    </article>

    <div class="editor-actions">
      <button class="btn btn-primary btn-sm" @click="addItem"><Plus :size="14" /> 添加新物品</button>
    </div>
  </section>
</template>

<style scoped>
.items-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.item-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.item-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.item-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: 1;
}

.item-name-input {
  font-weight: 600;
  max-width: 200px;
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: var(--space-3);
}

.field-grid label {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.checkbox-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-4);
}

.check {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-sm);
  cursor: pointer;
}

.effects-section {
  padding: var(--space-3);
  background: var(--bg-inset);
  border-radius: var(--radius-sm);
}

.effects-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-2);
}

.effect-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.effect-kind-select {
  flex: 1;
}

.effect-amount-input {
  flex: 1;
}

.empty-hint {
  padding: var(--space-6);
  text-align: center;
  color: var(--text-muted);
}
</style>

