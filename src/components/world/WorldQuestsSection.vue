<script setup lang="ts">
import { Plus, Trash2, ScrollText, Target, Award } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { QuestDefinition, WorldDefinition, ObjectiveDefinition, QuestStageDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

const questTypeOptions = [
  { value: "main", label: "主线 (main)" },
  { value: "side", label: "支线 (side)" },
  { value: "hidden", label: "隐藏 (hidden)" },
] as const;

const objectiveTypeOptions = [
  { value: "reach", label: "前往地点 (reach)" },
  { value: "talk", label: "与人交谈 (talk)" },
  { value: "kill", label: "击杀目标 (kill)" },
  { value: "collect", label: "收集物品 (collect)" },
  { value: "custom", label: "调查/自定义 (custom)" },
] as const;

function addQuest(): void {
  const quest: QuestDefinition = {
    id: uuid(),
    title: "新任务",
    description: "",
    type: "side",
    repeatable: false,
    prerequisites: [],
    stages: [
      {
        stageIndex: 0,
        title: "初始阶段",
        description: "",
        objectives: [],
      },
    ],
    objectives: [],
    successConditions: [],
    failureConditions: [],
    rewards: {
      experience: 50,
      currencies: {},
      items: [],
    },
    relatedCharacters: [],
    relatedLocations: [],
  };
  if (!model.value.quests) model.value.quests = [];
  model.value.quests.push(quest);
}

function removeQuest(id: string): void {
  model.value.quests = (model.value.quests ?? []).filter((q) => q.id !== id);
}

function addObjective(quest: QuestDefinition): void {
  const obj: ObjectiveDefinition = {
    objectiveId: uuid(),
    description: "新目标",
    type: "reach",
    targetId: model.value.locations[0]?.id ?? "",
    required: 1,
  };
  quest.objectives.push(obj);
  // 同步到首个阶段
  if (quest.stages.length > 0) {
    quest.stages[0].objectives.push(obj);
  }
}

function removeObjective(quest: QuestDefinition, index: number): void {
  const removed = quest.objectives.splice(index, 1)[0];
  if (removed) {
    for (const stage of quest.stages) {
      stage.objectives = stage.objectives.filter((o) => o.objectiveId !== removed.objectiveId);
    }
  }
}

function addRewardItem(quest: QuestDefinition): void {
  if (!quest.rewards.items) quest.rewards.items = [];
  const defaultItem = model.value.items?.[0]?.id ?? "";
  quest.rewards.items.push({ itemId: defaultItem, quantity: 1 });
}

function removeRewardItem(quest: QuestDefinition, index: number): void {
  quest.rewards.items?.splice(index, 1);
}
</script>

<template>
  <section class="quests-form" aria-label="任务配置">
    <h2><ScrollText :size="18" /> 任务体系（{{ (model.quests ?? []).length }}）</h2>
    <p class="hint">设计主线故事、支线冒险与隐秘委托。阶段目标在达成后由规则引擎驱动自动推进与发奖。</p>

    <div v-if="!model.quests || model.quests.length === 0" class="empty-hint">
      当前世界暂无任务，点击下方按钮添加。
    </div>

    <article v-for="quest in model.quests ?? []" :key="quest.id" class="quest-editor panel">
      <header class="quest-header">
        <div class="quest-title">
          <input v-model="quest.title" class="input quest-title-input" placeholder="任务标题" />
          <span class="chip" :class="quest.type === 'main' ? 'chip-accent' : 'chip-info'">{{ quest.type }}</span>
          <span v-if="quest.repeatable" class="chip chip-success">可重复</span>
        </div>
        <button class="btn btn-ghost btn-icon btn-sm" title="删除任务" @click="removeQuest(quest.id)">
          <Trash2 :size="15" />
        </button>
      </header>

      <div class="field-grid">
        <label>
          标识 (ID)
          <input v-model="quest.id" class="input" placeholder="唯一标识" />
        </label>
        <label>
          类型
          <select v-model="quest.type" class="input">
            <option v-for="opt in questTypeOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </label>
        <label>
          超时限制（回合数，可选）
          <input v-model.number="quest.timeoutTurns" class="input" type="number" min="1" placeholder="留空为无时限" />
        </label>
        <label>
          任务发放者 NPC
          <select v-model="quest.rewardGiverNpcId" class="input">
            <option :value="undefined">无特定 NPC</option>
            <option v-for="c in model.npcs" :key="c.id" :value="c.id">{{ c.name }} ({{ c.id }})</option>
          </select>
        </label>
      </div>

      <label>
        任务背景与简介
        <textarea v-model="quest.description" class="input" rows="2" placeholder="任务详细背景描述" />
      </label>

      <div class="checkbox-row">
        <label class="check"><input v-model="quest.repeatable" type="checkbox" /> 允许重复接受</label>
      </div>

      <!-- 目标列表 -->
      <div class="objectives-section">
        <div class="section-subhead">
          <h4><Target :size="14" /> 任务目标（{{ quest.objectives.length }}）</h4>
          <button class="btn btn-sm btn-ghost" @click="addObjective(quest)"><Plus :size="13" /> 添加目标</button>
        </div>
        <div v-for="(obj, index) in quest.objectives" :key="obj.objectiveId" class="objective-row">
          <select v-model="obj.type" class="input obj-type-select">
            <option v-for="t in objectiveTypeOptions" :key="t.value" :value="t.value">{{ t.label }}</option>
          </select>
          <input v-model="obj.description" class="input obj-desc-input" placeholder="目标人话描述" />
          
          <!-- 目标对象 -->
          <select v-if="obj.type === 'reach'" v-model="obj.targetId" class="input obj-target-select">
            <option value="">选择地点</option>
            <option v-for="loc in model.locations" :key="loc.id" :value="loc.id">{{ loc.name }}</option>
          </select>
          <select v-else-if="obj.type === 'talk' || obj.type === 'kill'" v-model="obj.targetId" class="input obj-target-select">
            <option value="">选择 NPC</option>
            <option v-for="npc in model.npcs" :key="npc.id" :value="npc.id">{{ npc.name }}</option>
          </select>
          <select v-else-if="obj.type === 'collect'" v-model="obj.targetId" class="input obj-target-select">
            <option value="">选择物品</option>
            <option v-for="item in model.items" :key="item.id" :value="item.id">{{ item.name }}</option>
          </select>
          <input v-else v-model="obj.targetId" class="input obj-target-select" placeholder="自定义目标 ID" />

          <input v-model.number="obj.required" class="input obj-num-input" type="number" min="1" placeholder="数量" />
          <button class="btn btn-ghost btn-icon btn-sm" title="删除目标" @click="removeObjective(quest, index)">
            <Trash2 :size="13" />
          </button>
        </div>
      </div>

      <!-- 奖励列表 -->
      <div class="rewards-section">
        <div class="section-subhead">
          <h4><Award :size="14" /> 完成奖励</h4>
        </div>
        <div class="rewards-grid">
          <label>
            获得经验
            <input v-model.number="quest.rewards.experience" class="input" type="number" min="0" />
          </label>
        </div>
        <div class="reward-items-list">
          <div class="section-subhead" style="margin-top: var(--space-2);">
            <span class="hint">物品奖励（{{ (quest.rewards.items ?? []).length }}）</span>
            <button class="btn btn-sm btn-ghost" @click="addRewardItem(quest)"><Plus :size="12" /> 添加物品奖励</button>
          </div>
          <div v-for="(rewItem, rIdx) in quest.rewards.items ?? []" :key="rIdx" class="reward-item-row">
            <select v-model="rewItem.itemId" class="input">
              <option value="">选择物品</option>
              <option v-for="it in model.items" :key="it.id" :value="it.id">{{ it.name }} ({{ it.id }})</option>
            </select>
            <input v-model.number="rewItem.quantity" class="input obj-num-input" type="number" min="1" />
            <button class="btn btn-ghost btn-icon btn-sm" @click="removeRewardItem(quest, rIdx)">
              <Trash2 :size="12" />
            </button>
          </div>
        </div>
      </div>
    </article>

    <div class="editor-actions">
      <button class="btn btn-primary btn-sm" @click="addQuest"><Plus :size="14" /> 添加新任务</button>
    </div>
  </section>
</template>

<style scoped>
.quests-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.quest-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.quest-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.quest-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: 1;
}

.quest-title-input {
  font-weight: 600;
  max-width: 240px;
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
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

.objectives-section, .rewards-section {
  padding: var(--space-3);
  background: var(--bg-inset);
  border-radius: var(--radius-sm);
}

.section-subhead {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-2);
}

.objective-row, .reward-item-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.obj-type-select {
  width: 150px;
}

.obj-desc-input {
  flex: 1;
}

.obj-target-select {
  width: 160px;
}

.obj-num-input {
  width: 70px;
}

.rewards-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
  gap: var(--space-2);
}

.rewards-grid label {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.empty-hint {
  padding: var(--space-6);
  text-align: center;
  color: var(--text-muted);
}
</style>

