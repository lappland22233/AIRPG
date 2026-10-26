<script setup lang="ts">
import type { WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });
model.value.narrativeConfig.npcAgency ??= { enabled: false, maxNpcActorsPerTurn: 2 };

const lengthOptions = [
  { value: "short", label: "简短" },
  { value: "medium", label: "适中" },
  { value: "long", label: "详尽" },
];

const pacingOptions = [
  { value: "slow", label: "舒缓" },
  { value: "balanced", label: "均衡" },
  { value: "fast", label: "紧凑" },
];

const intensityOptions = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
];

const sensitivityOptions = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
];

const ratioFields: Array<{ key: "dialogueRatio" | "npcProactivity" | "explorationFreedom" | "relationshipPace" | "freshness"; label: string }> = [
  { key: "dialogueRatio", label: "对话占比" },
  { key: "npcProactivity", label: "NPC 主动性" },
  { key: "explorationFreedom", label: "探索自由度" },
  { key: "relationshipPace", label: "关系发展速度" },
  { key: "freshness", label: "叙事新鲜度" },
];
</script>

<template>
  <div class="section-form">
    <p class="hint">这些参数进入 AI 叙事指令，影响生成风格与节奏。NPC 自主行动为可选 AI 功能，会增加调用费用；所有状态提议仍由规则引擎复核。</p>

    <div class="field-row">
      <div class="field">
        <label class="label" for="narr-lang">语言</label>
        <select id="narr-lang" v-model="model.narrativeConfig.language" class="select">
          <option value="zh-CN">简体中文</option>
          <option value="en">English</option>
        </select>
      </div>
      <div class="field">
        <label class="label" for="narr-length">描述长度</label>
        <select id="narr-lang-length" v-model="model.narrativeConfig.descriptionLength" class="select">
          <option v-for="o in lengthOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
    </div>

    <div class="field-row">
      <div class="field">
        <label class="label" for="narr-pacing">剧情推进速度</label>
        <select id="narr-pacing" v-model="model.narrativeConfig.pacing" class="select">
          <option v-for="o in pacingOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
      <div class="field">
        <label class="label" for="narr-conflict">主动冲突强度</label>
        <select id="narr-conflict" v-model="model.narrativeConfig.conflictIntensity" class="select">
          <option v-for="o in intensityOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
    </div>

    <div class="field-row">
      <div class="field">
        <label class="label" for="narr-rep">重复检测敏感度</label>
        <select id="narr-rep" v-model="model.narrativeConfig.repetitionSensitivity" class="select">
          <option v-for="o in sensitivityOptions" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
      </div>
      <div class="field checks">
        <label class="check"><input v-model="model.narrativeConfig.allowHiddenEvents" type="checkbox" /> 允许 AI 提出隐藏事件</label>
        <label class="check"><input v-model="model.narrativeConfig.allowIrreversibleEvents" type="checkbox" /> 允许 AI 提出不可逆剧情事件（仍需规则校验与确认）</label>
      </div>
    </div>

    <div v-for="f in ratioFields" :key="f.key" class="slider-field">
      <label class="label">{{ f.label }}：{{ Math.round(model.narrativeConfig[f.key] * 100) }}%</label>
      <input v-model.number="model.narrativeConfig[f.key]" type="range" min="0" max="1" step="0.05" />
    </div>

    <div class="field-row agency-settings">
      <label class="check"><input v-model="model.narrativeConfig.npcAgency!.enabled" type="checkbox" /> 启用附近 NPC 自主行动（每个玩家回合单独进行 AI 判定）</label>
      <div class="field">
        <label class="label" for="npc-agency-count">每回合参与判定的 NPC 上限</label>
        <input id="npc-agency-count" v-model.number="model.narrativeConfig.npcAgency!.maxNpcActorsPerTurn" class="input" type="number" min="1" max="3" step="1" :disabled="!model.narrativeConfig.npcAgency?.enabled" />
        <p class="hint">仅限当前地点存活角色。普通交谈、移动、认知和关系变化可以自动结算；任务、队伍、物品或经济等重要提议需确认。战斗中不运行。</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.field-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-4);
}

.checks {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  justify-content: center;
}

.check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.slider-field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.slider-field input[type="range"] {
  width: 100%;
  accent-color: var(--accent);
}

@media (max-width: 640px) {
  .field-row {
    grid-template-columns: 1fr;
  }
}
</style>
