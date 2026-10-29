<script setup lang="ts">
import { Plus, Trash2 } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { LocationDefinition, WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

const locationTypes: Array<{ value: LocationDefinition["type"]; label: string }> = [
  { value: "town", label: "城镇" },
  { value: "wilderness", label: "荒野" },
  { value: "dungeon", label: "迷宫" },
  { value: "interior", label: "室内" },
  { value: "special", label: "特殊" },
];

function addLocation(): void {
  model.value.locations.push({
    id: uuid(),
    name: "新地点",
    description: "",
    type: "wilderness",
    dangerLevel: 1,
    discoveredByDefault: false,
  });
}

function removeLocation(id: string): void {
  model.value.locations = model.value.locations.filter((l) => l.id !== id);
  model.value.connections = model.value.connections.filter((c) => c.fromId !== id && c.toId !== id);
}

function addConnection(): void {
  if (model.value.locations.length < 2) return;
  model.value.connections.push({
    id: uuid(),
    fromId: model.value.locations[0].id,
    toId: model.value.locations[1].id,
    travelMinutes: 10,
    bidirectional: true,
  });
}

function removeConnection(id: string): void {
  model.value.connections = model.value.connections.filter((c) => c.id !== id);
}

function locationName(id: string): string {
  return model.value.locations.find((l) => l.id === id)?.name ?? "（已删除）";
}
</script>

<template>
  <div class="section-form">
    <h3 class="sub-title">地点</h3>
    <table class="loc-table">
      <thead>
        <tr>
          <th>名称</th>
          <th>类型</th>
          <th>描述</th>
          <th>危险度</th>
          <th>默认发现</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="loc in model.locations" :key="loc.id">
          <td><input v-model="loc.name" class="input" type="text" /></td>
          <td>
            <select v-model="loc.type" class="select">
              <option v-for="t in locationTypes" :key="t.value" :value="t.value">{{ t.label }}</option>
            </select>
          </td>
          <td><input v-model="loc.description" class="input" type="text" placeholder="地点环境描述..." /></td>
          <td><input v-model.number="loc.dangerLevel" class="input" type="number" min="0" max="10" /></td>
          <td><input v-model="loc.discoveredByDefault" type="checkbox" /></td>
          <td>
            <button class="btn btn-ghost btn-icon btn-sm" title="删除地点" @click="removeLocation(loc.id)">
              <Trash2 :size="14" />
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <button class="btn btn-sm" @click="addLocation"><Plus :size="14" /> 添加地点</button>

    <h3 class="sub-title">连接（旅行路线）</h3>
    <div v-if="model.connections.length === 0" class="hint">尚无连接。地点之间没有连接时玩家无法移动。</div>
    <table v-else class="loc-table">
      <thead>
        <tr>
          <th>起点</th>
          <th>终点</th>
          <th>分钟</th>
          <th>双向</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="conn in model.connections" :key="conn.id">
          <td>
            <select v-model="conn.fromId" class="select">
              <option v-for="loc in model.locations" :key="loc.id" :value="loc.id">{{ loc.name }}</option>
            </select>
          </td>
          <td>
            <select v-model="conn.toId" class="select">
              <option v-for="loc in model.locations" :key="loc.id" :value="loc.id">{{ loc.name }}</option>
            </select>
          </td>
          <td><input v-model.number="conn.travelMinutes" class="input" type="number" min="0" /></td>
          <td><input v-model="conn.bidirectional" type="checkbox" /></td>
          <td>
            <button class="btn btn-ghost btn-icon btn-sm" title="删除连接" @click="removeConnection(conn.id)">
              <Trash2 :size="14" />
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <button v-if="model.locations.length >= 2" class="btn btn-sm" @click="addConnection">
      <Plus :size="14" /> 添加连接
    </button>
    <p class="hint">当前地点 {{ locationName(model.locations[0]?.id ?? "") || "—" }} 等 {{ model.locations.length }} 个，连接 {{ model.connections.length }} 条。</p>
  </div>
</template>

<style scoped>
.sub-title {
  font-size: var(--text-base);
  color: var(--text-secondary);
}

.loc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--text-sm);
}

.loc-table th {
  text-align: left;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.loc-table td {
  padding: var(--space-1) var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.loc-table input[type="number"] {
  width: 80px;
}
</style>
