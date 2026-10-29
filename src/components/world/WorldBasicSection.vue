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

function toggleGodMode(enabled: boolean): void {
  if (enabled) {
    model.value.godMode = {
      enabled: true,
      directives: model.value.godMode?.directives ?? "",
    };
  } else if (model.value.godMode) {
    model.value.godMode.enabled = false;
  }
}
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
    <div class="field">
      <div class="god-toggle-header">
        <label class="label" for="world-god-enabled">God 模式（导演模式）预设</label>
        <label class="toggle-checkbox">
          <input
            id="world-god-enabled"
            type="checkbox"
            :checked="model.godMode?.enabled ?? false"
            @change="(e) => toggleGodMode((e.target as HTMLInputElement).checked)"
          />
          <span>{{ model.godMode?.enabled ? '默认开启' : '默认关闭' }}</span>
        </label>
      </div>
      <p class="hint">开启后，创建此世界开局时将默认启用导演模式，AI 叙事将遵循预设的指示（Directives）。</p>
      <div v-if="model.godMode?.enabled" class="directives-box">
        <label class="label" for="world-god-directives">初始导演设定 / 指示</label>
        <textarea
          id="world-god-directives"
          v-model="model.godMode.directives"
          class="textarea"
          rows="3"
          placeholder="例如：城主是玩家的幕后盟友；酒馆老板知晓城内所有密道暗门。"
        ></textarea>
      </div>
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

.god-toggle-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.toggle-checkbox {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  cursor: pointer;
}

.directives-box {
  margin-top: var(--space-2);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

@media (max-width: 640px) {
  .field-row {
    grid-template-columns: 1fr;
  }
}
</style>
