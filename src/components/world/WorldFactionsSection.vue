<script setup lang="ts">
import { Plus, Trash2, Shield, Users, Network } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { FactionDefinition, WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

function addFaction(): void {
  const faction: FactionDefinition = {
    id: uuid(),
    name: "新势力阵营",
    description: "",
    defaultRelation: 0,
    relationsToOtherFactions: {},
  };
  if (!model.value.factions) model.value.factions = [];
  model.value.factions.push(faction);
}

function removeFaction(id: string): void {
  model.value.factions = (model.value.factions ?? []).filter((f) => f.id !== id);
  // 清理 NPC 的势力引用
  for (const npc of model.value.npcs ?? []) {
    if (npc.factionId === id) npc.factionId = undefined;
  }
  // 清理其它势力对该势力的关系记录
  for (const f of model.value.factions ?? []) {
    if (f.relationsToOtherFactions && id in f.relationsToOtherFactions) {
      delete f.relationsToOtherFactions[id];
    }
  }
}

function otherFactions(currentId: string): FactionDefinition[] {
  return (model.value.factions ?? []).filter((f) => f.id !== currentId);
}

function addInterFactionRelation(faction: FactionDefinition, targetId: string): void {
  if (!faction.relationsToOtherFactions) faction.relationsToOtherFactions = {};
  if (!targetId || targetId in faction.relationsToOtherFactions) return;
  faction.relationsToOtherFactions[targetId] = 0;
}

function removeInterFactionRelation(faction: FactionDefinition, targetId: string): void {
  if (faction.relationsToOtherFactions) {
    delete faction.relationsToOtherFactions[targetId];
  }
}

function factionName(id: string): string {
  return model.value.factions?.find((f) => f.id === id)?.name ?? id;
}
</script>

<template>
  <div class="factions-form">
    <div class="section-intro">
      <p class="hint">
        配置世界中的势力/派系组织。NPC 可隶属于指定势力；玩家与势力的声望以及势力之间的互相关系影响对白、交易折扣与冲突判定。
      </p>
    </div>

    <div v-if="(model.factions ?? []).length === 0" class="empty-state panel">
      <Shield :size="32" class="empty-icon" />
      <p>世界中暂无势力。创建势力后，可在「NPC 名册」中为角色指派所属势力。</p>
      <button class="btn btn-primary btn-sm" @click="addFaction"><Plus :size="14" /> 创建第一个势力</button>
    </div>

    <article v-for="faction in model.factions ?? []" :key="faction.id" class="faction-card panel">
      <header class="card-head">
        <div class="head-left">
          <Shield :size="16" class="icon" />
          <input v-model="faction.name" class="input name-input" placeholder="势力名称" />
          <span class="id-tag">ID: {{ faction.id }}</span>
        </div>
        <button class="btn btn-ghost btn-icon btn-sm text-danger" title="删除势力" @click="removeFaction(faction.id)">
          <Trash2 :size="14" />
        </button>
      </header>

      <div class="grid-row">
        <label>
          默认好感度 / 声望初值（-100 ~ 100）
          <input v-model.number="faction.defaultRelation" class="input" type="number" min="-100" max="100" />
        </label>
      </div>

      <label>
        势力理念与背景描述
        <textarea v-model="faction.description" class="input" rows="2" placeholder="描写势力的组织形态、核心信条、势力范围与社会地位" />
      </label>

      <!-- 势力间外交关系 -->
      <div class="relations-box">
        <div class="box-head">
          <span class="box-title"><Network :size="14" /> 与其他势力的外交关系</span>
          <div v-if="otherFactions(faction.id).length > 0" class="add-rel-inline">
            <select :id="`add-rel-${faction.id}`" class="input input-sm" @change="(e) => {
              const val = (e.target as HTMLSelectElement).value;
              if (val) {
                addInterFactionRelation(faction, val);
                (e.target as HTMLSelectElement).value = '';
              }
            }">
              <option value="">+ 添加关联势力关系…</option>
              <option
                v-for="target in otherFactions(faction.id).filter(o => !(o.id in (faction.relationsToOtherFactions ?? {})))"
                :key="target.id"
                :value="target.id"
              >
                {{ target.name }}
              </option>
            </select>
          </div>
        </div>

        <div v-if="!faction.relationsToOtherFactions || Object.keys(faction.relationsToOtherFactions).length === 0" class="hint no-rel">
          暂无跨势力外交设定（默认中立 0）。
        </div>

        <div v-else class="rel-list">
          <div v-for="(val, targetId) in faction.relationsToOtherFactions" :key="targetId" class="rel-item">
            <span class="target-name">{{ factionName(targetId as string) }}</span>
            <div class="rel-control">
              <input
                v-model.number="faction.relationsToOtherFactions[targetId]"
                class="input input-sm rel-input"
                type="number"
                min="-100"
                max="100"
              />
              <span class="rel-badge" :class="{
                'rel-friendly': (faction.relationsToOtherFactions[targetId] ?? 0) > 20,
                'rel-hostile': (faction.relationsToOtherFactions[targetId] ?? 0) < -20,
                'rel-neutral': Math.abs(faction.relationsToOtherFactions[targetId] ?? 0) <= 20
              }">
                {{ (faction.relationsToOtherFactions[targetId] ?? 0) > 20 ? '友好' : (faction.relationsToOtherFactions[targetId] ?? 0) < -20 ? '敌对' : '中立' }}
              </span>
              <button class="btn btn-ghost btn-icon btn-sm" title="移除关系" @click="removeInterFactionRelation(faction, targetId as string)">
                <Trash2 :size="12" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </article>

    <div v-if="(model.factions ?? []).length > 0" class="editor-actions">
      <button class="btn btn-primary btn-sm" @click="addFaction"><Plus :size="14" /> 添加新势力</button>
    </div>
  </div>
</template>

<style scoped>
.factions-form {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.section-intro {
  margin-bottom: var(--space-2);
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  padding: var(--space-8);
  text-align: center;
  color: var(--text-muted);
}

.empty-icon {
  opacity: 0.4;
}

.faction-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}

.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.head-left {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex: 1;
}

.name-input {
  max-width: 280px;
  font-weight: 600;
}

.id-tag {
  font-size: var(--text-xs);
  color: var(--text-muted);
  font-family: monospace;
}

.grid-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: var(--space-3);
}

.relations-box {
  background: var(--bg-canvas);
  padding: var(--space-3);
  border-radius: var(--radius-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.box-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.box-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-xs);
  font-weight: 600;
  color: var(--text-muted);
}

.no-rel {
  font-size: var(--text-xs);
}

.rel-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.rel-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 4px 8px;
  background: var(--bg-surface);
  border-radius: var(--radius-sm);
  font-size: var(--text-sm);
}

.target-name {
  font-weight: 500;
}

.rel-control {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.rel-input {
  width: 70px;
  text-align: right;
}

.rel-badge {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
}

.rel-friendly {
  background: rgba(34, 197, 94, 0.15);
  color: #22c55e;
}

.rel-hostile {
  background: rgba(239, 68, 68, 0.15);
  color: #ef4444;
}

.rel-neutral {
  background: rgba(148, 163, 184, 0.15);
  color: #94a3b8;
}

.text-danger {
  color: var(--danger, #ef4444);
}

.editor-actions {
  display: flex;
  justify-content: flex-start;
  margin-top: var(--space-2);
}
</style>

