<script setup lang="ts">
import type { WorldDefinition, WorldStyle } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

const styles: Array<{ value: WorldStyle; label: string }> = [
  { value: "fantasy", label: "奇幻" },
  { value: "sci_fi", label: "科幻" },
  { value: "modern", label: "现代" },
  { value: "post_apocalyptic", label: "末日" },
  { value: "mystery", label: "悬疑" },
  { value: "cthulhu", label: "克苏鲁" },
  { value: "custom", label: "自定义" },
];
</script>

<template>
  <div class="section-form">
    <div class="field">
      <label class="label" for="world-name">世界名称 *</label>
      <input id="world-name" v-model="model.name" class="input" type="text" maxlength="60" placeholder="例如：灰鸦港的迷雾" />
    </div>
    <div class="field">
      <label class="label" for="world-style">风格预设</label>
      <select id="world-style" v-model="model.style" class="select">
        <option v-for="s in styles" :key="s.value" :value="s.value">{{ s.label }}</option>
      </select>
    </div>
    <div class="field">
      <label class="label" for="world-desc">简介</label>
      <textarea id="world-desc" v-model="model.description" class="textarea" placeholder="用一两句话描述这个世界的核心氛围与冲突"></textarea>
    </div>
    <div class="field-row">
      <div class="field">
        <label class="label" for="world-era">时代</label>
        <input id="world-era" v-model="model.era" class="input" type="text" placeholder="例如：迷雾历 412 年" />
      </div>
      <div class="field">
        <label class="label" for="world-geo">地理</label>
        <input id="world-geo" v-model="model.geography" class="input" type="text" placeholder="例如：北方悬崖海岸" />
      </div>
    </div>
    <div class="field">
      <label class="label" for="world-social">社会结构</label>
      <input id="world-social" v-model="model.socialStructure" class="input" type="text" placeholder="例如：商会共治，教团掌握信仰" />
    </div>
  </div>
</template>

<style scoped>
.section-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.field-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-4);
}

@media (max-width: 640px) {
  .field-row {
    grid-template-columns: 1fr;
  }
}
</style>
