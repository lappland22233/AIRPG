<script setup lang="ts">
import WorldStorySection from './WorldStorySection.vue';
import type { WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

/** 字符串列表 ↔ 多行文本 */
function listToText(list: string[]): string {
  return list.join("\n");
}

function textToList(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function bindList(key: "history" | "naturalLaws" | "supernaturalRules") {
  return {
    get: () => listToText(model.value.lore[key]),
    set: (text: string) => {
      model.value.lore[key] = textToList(text);
    },
  };
}

const history = bindList("history");
const laws = bindList("naturalLaws");
const supernatural = bindList("supernaturalRules");
</script>

<template>
  <div class="section-form">
    <p class="hint">每行一条。这些内容进入稳定 Prompt 前缀，是 AI 叙事的世界事实基础。</p>
    <div class="field">
      <label class="label" for="lore-history">历史事件</label>
      <textarea id="lore-history" :value="history.get()" class="textarea" @input="history.set(($event.target as HTMLTextAreaElement).value)"></textarea>
    </div>
    <div class="field">
      <label class="label" for="lore-tech">科技 / 魔法水平</label>
      <input id="lore-tech" v-model="model.lore.techLevel" class="input" type="text" placeholder="例如：中世纪早期" />
    </div>
    <div class="field">
      <label class="label" for="lore-laws">自然法则</label>
      <textarea id="lore-laws" :value="laws.get()" class="textarea" @input="laws.set(($event.target as HTMLTextAreaElement).value)"></textarea>
    </div>
    <div class="field">
      <label class="label" for="lore-super">超自然规则</label>
      <textarea id="lore-super" :value="supernatural.get()" class="textarea" @input="supernatural.set(($event.target as HTMLTextAreaElement).value)"></textarea>
    </div>
    <WorldStorySection v-model="model" />
  </div>
</template>
