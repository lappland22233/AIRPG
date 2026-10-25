<script setup lang="ts">
import type { WorldDefinition } from '@/types';
const model = defineModel<WorldDefinition>({ required: true });
function createStory(): void {
  model.value.story = { premise: '', centralConflict: '', canon: [], milestones: [], divergencePolicy: '玩家可以拒绝、绕路、倒戈；依实际行动推进后果，不强行回到既定路线。' };
}
function addBeat(): void {
  if (!model.value.story) return;
  let index = model.value.story.milestones.length + 1;
  while (model.value.story.milestones.some((beat) => beat.id === `beat-${index}`)) index++;
  model.value.story.milestones.push({ id: `beat-${index}`, title: '', situation: '' });
}
</script>

<template>
  <section class="story-section" aria-labelledby="story-title">
    <h3 id="story-title">剧情骨架 · 世界有方向，选择由你决定</h3>
    <p class="hint">固定世界事实与外界冲突，记录局势的自然演变。节点不是必须完成的玩家剧本；玩家拒绝或改变立场时，故事承认后果。</p>
    <button v-if="!model.story" class="btn" @click="createStory">添加剧情骨架</button>
    <template v-else>
      <label class="field"><span class="label">开场处境</span><textarea v-model="model.story.premise" class="textarea" maxlength="600" placeholder="玩家遇见的局势，不规定玩家会怎么做" /></label>
      <label class="field"><span class="label">核心冲突</span><textarea v-model="model.story.centralConflict" class="textarea" maxlength="600" placeholder="冲突双方为什么无法轻易妥协？" /></label>
      <label class="field"><span class="label">固定事实（每行一条，最多 12 条）</span><textarea class="textarea" :value="model.story.canon.join('\n')" @input="model.story.canon = ($event.target as HTMLTextAreaElement).value.split('\n').map(s => s.trim()).filter(Boolean)" placeholder="AI 不能随意改写的世界事实；不要写玩家必定选择什么" /></label>
      <div v-for="(beat, index) in model.story.milestones" :key="beat.id" class="story-beat">
        <div class="beat-heading"><strong>局势节点 {{ index + 1 }}</strong><button class="btn btn-sm" :aria-label="`移除局势节点 ${index + 1}`" @click="model.story.milestones.splice(index, 1)">移除</button></div>
        <label class="field"><span class="label">节点标题</span><input v-model="beat.title" class="input" maxlength="60" /></label>
        <label class="field"><span class="label">外界局势</span><textarea v-model="beat.situation" class="textarea" maxlength="600" placeholder="外界会发生什么变化，玩家可如何影响它？不要预设玩家行动或胜负" /></label>
        <label class="field"><span class="label">关联任务（可选）</span><select v-model="beat.questId" class="select"><option :value="undefined">不关联任务</option><option v-for="quest in model.quests" :key="quest.id" :value="quest.id">{{ quest.title }}</option></select></label>
      </div>
      <button class="btn" :disabled="model.story.milestones.length >= 8" @click="addBeat">添加局势节点</button>
      <label class="field"><span class="label">玩家偏离主线时</span><textarea v-model="model.story.divergencePolicy" class="textarea" maxlength="600" /></label>
    </template>
  </section>
</template>

<style scoped>
.story-section { display: grid; gap: var(--space-4); padding-top: var(--space-5); border-top: 1px solid var(--border-subtle); }
.story-beat { display: grid; gap: var(--space-3); padding: var(--space-4); border: 1px solid var(--border-subtle); border-radius: var(--radius-md); }
.beat-heading { display: flex; align-items: center; justify-content: space-between; }
</style>
