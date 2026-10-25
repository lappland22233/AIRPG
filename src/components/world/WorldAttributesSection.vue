<script setup lang="ts">
import { Plus, Trash2 } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { AttributeDefinition, WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

function addAttribute(): void {
  const attr: AttributeDefinition = {
    id: uuid(),
    name: "新属性",
    abbreviation: "NEW",
    min: 0,
    max: 100,
    defaultValue: 10,
    description: "",
    isPrimary: false,
  };
  model.value.attributeDefinitions.push(attr);
}

function removeAttribute(id: string): void {
  model.value.attributeDefinitions = model.value.attributeDefinitions.filter((a) => a.id !== id);
}
</script>

<template>
  <div class="section-form">
    <p class="hint">
      主属性参与升级分配；衍生属性（如命中、闪避）由公式计算。AI 可按世界观设置刻度，范围须为 0~1000 的整数。
    </p>
    <table class="attr-table">
      <thead>
        <tr>
          <th>名称</th>
          <th>缩写</th>
          <th>最小</th>
          <th>最大</th>
          <th>默认</th>
          <th>主属性</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(attr, index) in model.attributeDefinitions" :key="attr.id">
          <td><input v-model="attr.name" class="input" type="text" /></td>
          <td><input v-model="attr.abbreviation" class="input" type="text" maxlength="6" /></td>
          <td><input v-model.number="attr.min" class="input" type="number" min="0" max="1000" /></td>
          <td><input v-model.number="attr.max" class="input" type="number" min="0" max="1000" /></td>
          <td><input v-model.number="attr.defaultValue" class="input" type="number" min="0" max="1000" /></td>
          <td><input v-model="attr.isPrimary" type="checkbox" /></td>
          <td>
            <button class="btn btn-ghost btn-icon btn-sm" title="删除属性" @click="removeAttribute(attr.id)">
              <Trash2 :size="14" />
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <button class="btn btn-sm" @click="addAttribute"><Plus :size="14" /> 添加属性</button>
    <p class="hint">共 {{ model.attributeDefinitions.length }} 项（索引 {{ model.attributeDefinitions.map((a) => a.abbreviation).join(" / ") }}）</p>
  </div>
</template>

<style scoped>
.attr-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.attr-table th {
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.attr-table td {
  padding: var(--space-1) var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.attr-table input[type="number"] {
  width: 72px;
}

.attr-table input[type="text"] {
  min-width: 90px;
}
</style>
