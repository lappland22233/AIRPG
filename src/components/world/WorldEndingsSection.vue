<script setup lang="ts">
import { Plus, Trash2, Trophy, Compass } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { EndingDefinition, WorldDefinition, EndingConditionRule } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

function addEnding(): void {
  const ending: EndingDefinition = {
    id: uuid(),
    name: "新结局",
    description: "",
    isGoodEnding: true,
  };
  if (!model.value.endings) model.value.endings = [];
  model.value.endings.push(ending);

  // 初始化对应的结局规则
  if (!model.value.ruleset.endingConditions) model.value.ruleset.endingConditions = [];
  model.value.ruleset.endingConditions.push({
    endingId: ending.id,
    conditions: [{ kind: "questStatus", questId: model.value.quests?.[0]?.id ?? "", status: "completed" }],
  });
}

function removeEnding(id: string): void {
  model.value.endings = (model.value.endings ?? []).filter((e) => e.id !== id);
  if (model.value.ruleset.endingConditions) {
    model.value.ruleset.endingConditions = model.value.ruleset.endingConditions.filter((r) => r.endingId !== id);
  }
}

function conditionRuleFor(endingId: string): EndingConditionRule | undefined {
  return model.value.ruleset.endingConditions?.find((r) => r.endingId === endingId);
}

function ensureRuleFor(endingId: string): EndingConditionRule {
  if (!model.value.ruleset.endingConditions) model.value.ruleset.endingConditions = [];
  let rule = model.value.ruleset.endingConditions.find((r) => r.endingId === endingId);
  if (!rule) {
    rule = { endingId, conditions: [] };
    model.value.ruleset.endingConditions.push(rule);
  }
  return rule;
}

function addCondition(endingId: string): void {
  const rule = ensureRuleFor(endingId);
  rule.conditions.push({ kind: "questStatus", questId: model.value.quests?.[0]?.id ?? "", status: "completed" });
}

function setConditionKind(condIndex: number, endingId: string, kind: string): void {
  const rule = conditionRuleFor(endingId);
  if (!rule || !rule.conditions[condIndex]) return;
  if (kind === "questStatus") {
    rule.conditions[condIndex] = { kind: "questStatus", questId: model.value.quests?.[0]?.id ?? "", status: "completed" };
  } else if (kind === "atLocation") {
    rule.conditions[condIndex] = { kind: "atLocation", entityId: "player", locationId: model.value.locations?.[0]?.id ?? "" };
  } else {
    rule.conditions[condIndex] = { kind: "custom", conditionId: "custom_cond" };
  }
}

function removeCondition(endingId: string, index: number): void {
  const rule = conditionRuleFor(endingId);
  rule?.conditions.splice(index, 1);
}
</script>

<template>
  <section class="endings-form" aria-label="结局与裁定配置">
    <h2><Trophy :size="18" /> 世界结局与裁定策略（{{ (model.endings ?? []).length }}）</h2>
    <p class="hint">配置冒险旅途的终局走向与达成条件。支持加权裁定（依据支线与周任务影响值）或条件优先裁定。</p>

    <!-- 结局选择策略 -->
    <div class="strategy-card panel">
      <div class="field-row">
        <label>
          <strong><Compass :size="14" /> 结局裁定策略</strong>
          <select v-model="model.ruleset.endingSelection" class="input">
            <option value="influence_weighted">影响度加权裁定 (influence_weighted) - 推荐：根据玩家任务选择的累积倾向确定</option>
            <option value="first_match">顺序首项匹配 (first_match) - 满足首个条件即刻触发</option>
          </select>
        </label>
      </div>
      <p class="hint">影响度加权模式下，周任务和主支线任务的 endingInfluences 会累计分数，达到条件时选择得分最高结局。</p>
    </div>

    <div v-if="!model.endings || model.endings.length === 0" class="empty-hint">
      当前世界暂无结局，点击下方按钮添加。
    </div>

    <article v-for="ending in model.endings ?? []" :key="ending.id" class="ending-editor panel">
      <header class="ending-header">
        <div class="ending-title">
          <input v-model="ending.name" class="input ending-name-input" placeholder="结局名称" />
          <span class="chip" :class="ending.isGoodEnding ? 'chip-success' : 'chip-warning'">
            {{ ending.isGoodEnding ? "HE (胜利/善终)" : "BE (毁灭/遗憾)" }}
          </span>
        </div>
        <button class="btn btn-ghost btn-icon btn-sm" title="删除结局" @click="removeEnding(ending.id)">
          <Trash2 :size="15" />
        </button>
      </header>

      <div class="field-grid">
        <label>
          标识 (ID)
          <input v-model="ending.id" class="input" placeholder="唯一标识" />
        </label>
        <label class="check-inline">
          <input v-model="ending.isGoodEnding" type="checkbox" /> 判定为好结局 (isGoodEnding)
        </label>
      </div>

      <label>
        结局终篇描述
        <textarea v-model="ending.description" class="input" rows="3" placeholder="终幕剧情描述与尾声交代" />
      </label>

      <!-- 触发条件规则 -->
      <div class="conditions-box">
        <div class="box-head">
          <h4>触发判定条件（{{ (conditionRuleFor(ending.id)?.conditions ?? []).length }}）</h4>
          <button class="btn btn-sm btn-ghost" @click="addCondition(ending.id)"><Plus :size="13" /> 添加条件</button>
        </div>
        <div v-for="(cond, cIdx) in conditionRuleFor(ending.id)?.conditions ?? []" :key="cIdx" class="cond-row">
          <select :value="cond.kind" class="input cond-kind-select" @change="(e) => setConditionKind(cIdx, ending.id, (e.target as HTMLSelectElement).value)">
            <option value="questStatus">任务状态 (questStatus)</option>
            <option value="atLocation">到达地点 (atLocation)</option>
            <option value="custom">自定义条件 (custom)</option>
          </select>

          <!-- 任务状态 -->
          <template v-if="cond.kind === 'questStatus'">
            <select v-model="cond.questId" class="input cond-target-select">
              <option value="">选择任务</option>
              <option v-for="q in model.quests" :key="q.id" :value="q.id">{{ q.title }} ({{ q.id }})</option>
            </select>
            <select v-model="cond.status" class="input cond-kind-select" style="max-width: 100px;">
              <option value="completed">已完成</option>
              <option value="failed">已失败</option>
              <option value="active">进行中</option>
            </select>
          </template>

          <!-- 地点选择 -->
          <template v-else-if="cond.kind === 'atLocation'">
            <select v-model="cond.locationId" class="input cond-target-select">
              <option value="">选择地点</option>
              <option v-for="l in model.locations" :key="l.id" :value="l.id">{{ l.name }} ({{ l.id }})</option>
            </select>
          </template>

          <!-- 自定义 -->
          <template v-else-if="cond.kind === 'custom'">
            <input v-model="cond.conditionId" class="input cond-target-select" placeholder="自定义条件标识 (conditionId)" />
          </template>

          <button class="btn btn-ghost btn-icon btn-sm" @click="removeCondition(ending.id, cIdx)">
            <Trash2 :size="13" />
          </button>
        </div>
      </div>
    </article>

    <div class="editor-actions">
      <button class="btn btn-primary btn-sm" @click="addEnding"><Plus :size="14" /> 添加新结局</button>
    </div>
  </section>
</template>

<style scoped>
.endings-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.strategy-card {
  padding: var(--space-4);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.field-row label {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.ending-editor {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
}

.ending-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.ending-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: 1;
}

.ending-name-input {
  font-weight: 600;
  max-width: 240px;
}

.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: var(--space-3);
  align-items: center;
}

.field-grid label {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--text-secondary);
}

.check-inline {
  flex-direction: row !important;
  align-items: center;
  gap: var(--space-2) !important;
  font-size: var(--text-sm) !important;
  cursor: pointer;
  margin-top: var(--space-3);
}

.conditions-box {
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

.cond-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
}

.cond-kind-select {
  width: 200px;
}

.cond-target-select {
  flex: 1;
}

.empty-hint {
  padding: var(--space-6);
  text-align: center;
  color: var(--text-muted);
}
</style>

