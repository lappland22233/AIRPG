<script setup lang="ts">
import { Plus, Trash2, Calendar, Target, Award } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { WeeklyQuestTemplate, WorldDefinition, ObjectiveDefinition, WeeklyQuestRules } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

function ensureWeeklyRules(): WeeklyQuestRules {
  if (!model.value.ruleset.time.weekly) {
    model.value.ruleset.time.weekly = {
      enabled: true,
      periodDays: 7,
      questsPerWeek: 3,
      autoDeriveWhenPoolEmpty: true,
      derivedEndingInfluence: true,
    };
  }
  return model.value.ruleset.time.weekly;
}

const weeklyRules = ensureWeeklyRules();

function addWeeklyTemplate(): void {
  const tpl: WeeklyQuestTemplate = {
    id: uuid(),
    title: "新周常任务",
    description: "",
    objectives: [
      {
        objectiveId: uuid(),
        description: "周常目标",
        type: "collect",
        targetId: model.value.items?.[0]?.id ?? "",
        required: 3,
      },
    ],
    rewards: {
      experience: 100,
      currencies: {},
      items: [],
    },
    endingInfluences: [],
  };
  if (!model.value.weeklyQuestPool) model.value.weeklyQuestPool = [];
  model.value.weeklyQuestPool.push(tpl);
}

function removeWeeklyTemplate(id: string): void {
  model.value.weeklyQuestPool = (model.value.weeklyQuestPool ?? []).filter((t) => t.id !== id);
}

function addObjective(tpl: WeeklyQuestTemplate): void {
  const obj: ObjectiveDefinition = {
    objectiveId: uuid(),
    description: "周常目标",
    type: "reach",
    targetId: model.value.locations[0]?.id ?? "",
    required: 1,
  };
  tpl.objectives.push(obj);
}

function removeObjective(tpl: WeeklyQuestTemplate, index: number): void {
  tpl.objectives.splice(index, 1);
}
</script>

<template>
  <section class="weekly-form" aria-label="周任务配置">
    <h2><Calendar :size="18" /> 周常任务与循环机制</h2>
    <p class="hint">周常机制随游戏日自动推进，按周自动刷新任务候选并结算到期任务。未完成项到期作废不惩罚。</p>

    <!-- 基础周常规则 -->
    <article class="rules-card panel">
      <h3>周常循环规则参数</h3>
      <div class="checkbox-row" style="margin-bottom: var(--space-3);">
        <label class="check"><input v-model="weeklyRules.enabled" type="checkbox" /> 启用周任务系统</label>
        <label class="check"><input v-model="weeklyRules.autoDeriveWhenPoolEmpty" type="checkbox" /> 候选池不足时自动AI派生</label>
        <label class="check"><input v-model="weeklyRules.derivedEndingInfluence" type="checkbox" /> 派生任务参与结局加权</label>
      </div>

      <div class="field-grid">
        <label>
          循环周期（游戏日）
          <input v-model.number="weeklyRules.periodDays" class="input" type="number" min="1" max="30" />
        </label>
        <label>
          每周生成条数
          <input v-model.number="weeklyRules.questsPerWeek" class="input" type="number" min="1" max="10" />
        </label>
      </div>
    </article>

    <!-- 周任务候选池 -->
    <div class="pool-header">
      <h3>周任务候选池（{{ (model.weeklyQuestPool ?? []).length }}）</h3>
      <p class="hint">由引擎每周从此池中按权重抽取填补当前周任务；若池为空或条数不足且启用了自动派生，将由引擎兜底生成。</p>
    </div>

    <div v-if="!model.weeklyQuestPool || model.weeklyQuestPool.length === 0" class="empty-hint">
      当前周任务候选池为空（将依赖引擎自动派生）。可点击下方添加专属周常模板。
    </div>

    <article v-for="tpl in model.weeklyQuestPool ?? []" :key="tpl.id" class="tpl-editor panel">
      <header class="tpl-header">
        <div class="tpl-title">
          <input v-model="tpl.title" class="input tpl-title-input" placeholder="周常任务标题" />
        </div>
        <button class="btn btn-ghost btn-icon btn-sm" title="删除模板" @click="removeWeeklyTemplate(tpl.id)">
          <Trash2 :size="15" />
        </button>
      </header>

      <div class="field-grid">
        <label>
          标识 (ID)
          <input v-model="tpl.id" class="input" placeholder="唯一标识" />
        </label>
        <label>
          倾向结局（结局加权影响）
          <select v-model="tpl.endingInfluences" class="input" multiple>
            <option v-for="ed in model.endings" :key="ed.id" :value="ed.id">{{ ed.name }} ({{ ed.id }})</option>
          </select>
        </label>
      </div>

      <label>
        周常描述
        <textarea v-model="tpl.description" class="input" rows="2" placeholder="任务说明" />
      </label>

      <!-- 目标配置 -->
      <div class="objectives-box">
        <div class="box-head">
          <h4><Target :size="13" /> 目标设定（{{ tpl.objectives.length }}）</h4>
          <button class="btn btn-sm btn-ghost" @click="addObjective(tpl)"><Plus :size="12" /> 添加目标</button>
        </div>
        <div v-for="(obj, oIdx) in tpl.objectives" :key="obj.objectiveId" class="obj-row">
          <select v-model="obj.type" class="input obj-type-sel">
            <option value="collect">收集物品 (collect)</option>
            <option value="kill">击杀目标 (kill)</option>
            <option value="talk">交谈目标 (talk)</option>
            <option value="reach">前往地点 (reach)</option>
          </select>
          <input v-model="obj.description" class="input obj-desc-inp" placeholder="目标人话描述" />
          <input v-model.number="obj.required" class="input obj-req-inp" type="number" min="1" placeholder="数量" />
          <button class="btn btn-ghost btn-icon btn-sm" @click="removeObjective(tpl, oIdx)">
            <Trash2 :size="12" />
          </button>
        </div>
      </div>

      <!-- 奖励配置 -->
      <div class="rewards-box">
        <h4><Award :size="13" /> 奖励经验</h4>
        <input v-model.number="tpl.rewards.experience" class="input" type="number" min="0" placeholder="经验值" />
      </div>
    </article>

    <div class="editor-actions">
      <button class="btn btn-primary btn-sm" @click="addWeeklyTemplate"><Plus :size="14" /> 添加周常模板</button>
    </div>
  </section>
</template>

<style scoped>
.weekly-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.rules-card {
  padding: var(--space-4);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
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

.tpl-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.tpl-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.tpl-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: 1;
}

.tpl-title-input {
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

.objectives-box, .rewards-box {
  padding: var(--space-3);
  background: var(--bg-inset);
  border-radius: var(--radius-sm);
}

.box-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: var(--space-2);
}

.obj-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.obj-type-sel {
  width: 160px;
}

.obj-desc-inp {
  flex: 1;
}

.obj-req-inp {
  width: 70px;
}

.empty-hint {
  padding: var(--space-6);
  text-align: center;
  color: var(--text-muted);
}
</style>

