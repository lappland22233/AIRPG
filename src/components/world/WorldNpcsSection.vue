<script setup lang="ts">
/**
 * NPC 名册编辑（此前的编辑器没有这一节：自定义世界观无法添加 NPC，
 * 导致开局后没有可交谈对象、剧情推不动）。名册条目在开局时按 CHARACTER_SPAWNED 事件生成角色。
 */

import { Plus, Trash2 } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

function addNpc(): void {
  model.value.npcs = model.value.npcs ?? [];
  model.value.npcs.push({
    id: `npc-${uuid().slice(0, 8)}`,
    name: "新角色",
    description: "",
    locationId: model.value.locations[0]?.id ?? "",
    level: 1,
  });
}

function removeNpc(id: string): void {
  model.value.npcs = (model.value.npcs ?? []).filter((n) => n.id !== id);
}

function locationName(id: string): string {
  return model.value.locations.find((l) => l.id === id)?.name ?? "（未指定/已删除）";
}
</script>

<template>
  <div class="section-form">
    <h3 class="sub-title">初始 NPC 名册（{{ model.npcs?.length ?? 0 }}）</h3>
    <p class="hint">
      名册里的角色会在开局时按地点生成；没有 NPC 时玩家无处交谈、也拿不到线索，剧情会原地打转。
      想省事可以用「AI 生成」页按世界观一键生成地点与 NPC。
    </p>

    <div v-if="model.locations.length === 0" class="hint">
      还没有地点：NPC 必须落在某个地点上，请先在「地点与连接」里添加地点。
    </div>

    <table v-else-if="(model.npcs?.length ?? 0) > 0" class="npc-table">
      <thead>
        <tr>
          <th>名称</th>
          <th>描述（身份 / 性格 / 态度）</th>
          <th>所在地点</th>
          <th>阵营</th>
          <th>等级</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="npc in model.npcs" :key="npc.id">
          <td><input v-model="npc.name" class="input" type="text" /></td>
          <td><input v-model="npc.description" class="input" type="text" /></td>
          <td>
            <select v-model="npc.locationId" class="select">
              <option v-for="loc in model.locations" :key="loc.id" :value="loc.id">{{ loc.name }}</option>
            </select>
          </td>
          <td>
            <select v-model="npc.factionId" class="select">
              <option :value="undefined">（无）</option>
              <option v-for="f in model.factions" :key="f.id" :value="f.id">{{ f.name }}</option>
            </select>
          </td>
          <td><input v-model.number="npc.level" class="input" type="number" min="1" max="10" /></td>
          <td>
            <button class="btn btn-ghost btn-icon btn-sm" title="删除 NPC" @click="removeNpc(npc.id)">
              <Trash2 :size="14" />
            </button>
          </td>
        </tr>
      </tbody>
    </table>

    <button class="btn btn-sm" :disabled="model.locations.length === 0" @click="addNpc">
      <Plus :size="14" /> 添加 NPC
    </button>

    <p v-if="(model.npcs?.length ?? 0) > 0" class="hint">
      当前名册：{{ model.npcs!.map((n) => `${n.name}（${locationName(n.locationId)}）`).join("、") }}
    </p>
  </div>
</template>

<style scoped>
.sub-title {
  font-size: var(--text-base);
  color: var(--text-secondary);
}

.npc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.npc-table th {
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.npc-table td {
  padding: var(--space-1) var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.npc-table input[type="number"] {
  width: 70px;
}
</style>
