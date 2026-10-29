<script setup lang="ts">
/**
 * NPC 名册编辑（含「初始队友」设定环节）：
 * - 描述：身份与处境（给玩家看）
 * - 个性提示词：写给模型看的说话风格/价值观/忌讳，进入每回合的【在场角色】与【队伍】
 * - 初始关系：对玩家的信任/敌意/尊重/好感度（开局即写入，之后只能由事件推进）
 * - 初始队友：勾选后开局即在队伍中（随玩家移动、同地点参战、可被召唤）
 */

import { Plus, Trash2 } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { NpcDefinition, WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });

/** 初始关系字段（与 NpcInitialRelationship 对应） */
const relationFields: Array<{ key: "trust" | "hostility" | "respect" | "favorability"; label: string; hint: string }> = [
  { key: "trust", label: "信任", hint: "靠做事积累" },
  { key: "hostility", label: "敌意", hint: "越高越对立" },
  { key: "respect", label: "尊重", hint: "对能力与品行的评价" },
  { key: "favorability", label: "好感", hint: "NPC 对玩家的好感度" },
];

function addNpc(): void {
  model.value.npcs = model.value.npcs ?? [];
  model.value.npcs.push({
    id: `npc-${uuid().slice(0, 8)}`,
    name: "新角色",
    description: "",
    locationId: model.value.locations[0]?.id ?? "",
    level: 1,
    personality: "",
    initialRelationship: undefined,
    isCompanion: false,
  });
}

function setRelation(npc: NpcDefinition, key: "trust" | "hostility" | "respect" | "favorability", event: Event): void {
  const value = (event.target as HTMLInputElement).value;
  if (value === "") {
    if (npc.initialRelationship) delete npc.initialRelationship[key];
    return;
  }
  npc.initialRelationship ??= {};
  npc.initialRelationship[key] = Number(value);
}

function removeNpc(id: string): void {
  model.value.npcs = (model.value.npcs ?? []).filter((n) => n.id !== id);
}

function locationName(id: string): string {
  return model.value.locations.find((l) => l.id === id)?.name ?? "（未指定/已删除）";
}

const companionCount = (): number => (model.value.npcs ?? []).filter((n) => n.isCompanion).length;
</script>

<template>
  <div class="section-form">
    <h3 class="sub-title">初始 NPC 名册（{{ model.npcs?.length ?? 0 }}）</h3>
    <p class="hint">
      名册里的角色会在开局时按地点生成；没有 NPC 时玩家无处交谈、也拿不到线索，剧情会原地打转。
      勾选<strong>初始队友</strong>的角色开局就在队伍里（随你移动、同地点参战、走散可召唤）；
      <strong>个性提示词</strong>会随每回合的上下文一起给模型，用来保持这个角色的说话风格与价值观一致。
      想省事可以用「AI 生成」页按世界观一键生成地点、NPC 与初始队友。
    </p>

    <div v-if="model.locations.length === 0" class="hint">
      还没有地点：NPC 必须落在某个地点上，请先在「地点与连接」里添加地点。
    </div>

    <div v-else class="npc-cards">
      <article v-for="npc in model.npcs ?? []" :key="npc.id" class="npc-card">
        <div class="npc-row">
          <label class="field">
            <span class="label">名称</span>
            <input v-model="npc.name" class="input" type="text" />
          </label>
          <label class="field">
            <span class="label">所在地点</span>
            <select v-model="npc.locationId" class="select">
              <option v-for="loc in model.locations" :key="loc.id" :value="loc.id">{{ loc.name }}</option>
            </select>
          </label>
          <label class="field">
            <span class="label">阵营</span>
            <select v-model="npc.factionId" class="select">
              <option :value="undefined">（无）</option>
              <option v-for="f in model.factions" :key="f.id" :value="f.id">{{ f.name }}</option>
            </select>
          </label>
          <label class="field narrow">
            <span class="label">等级</span>
            <input v-model.number="npc.level" class="input" type="number" min="1" max="10" />
          </label>
          <button class="btn btn-ghost btn-icon btn-sm" title="删除 NPC" @click="removeNpc(npc.id)">
            <Trash2 :size="14" />
          </button>
        </div>

        <label class="field">
          <span class="label">描述（身份与处境，给玩家看）</span>
          <input v-model="npc.description" class="input" type="text" />
        </label>

        <label class="field">
          <span class="label">个性提示词（≤200 字，写给模型看）</span>
          <textarea
            v-model="npc.personality"
            class="textarea"
            rows="2"
            placeholder="例如：说话简短、爱用比喻；对陌生人有戒心，被善待后会笨拙地回报；忌讳别人提「烙印」两个字。"
          />
        </label>

        <div class="npc-row">
          <span class="label">初始关系（对玩家）</span>
          <label v-for="f in relationFields" :key="f.key" class="field narrow" :title="f.hint">
            <span class="label">{{ f.label }}</span>
            <input
              :value="npc.initialRelationship?.[f.key] ?? ''"
              @input="setRelation(npc, f.key, $event)"
              class="input"
              type="number"
              min="-100"
              max="100"
            />
          </label>
          <label class="check">
            <input v-model="npc.isCompanion" type="checkbox" /> 初始队友
          </label>
        </div>
      </article>
    </div>

    <button class="btn btn-sm" :disabled="model.locations.length === 0" @click="addNpc">
      <Plus :size="14" /> 添加 NPC
    </button>

    <p v-if="(model.npcs?.length ?? 0) > 0" class="hint">
      当前名册：{{ model.npcs!.map((n) => `${n.name}（${locationName(n.locationId)}${n.isCompanion ? " · 初始队友" : ""}）`).join("、") }}
      <template v-if="companionCount() > 6">· 初始队友较多（{{ companionCount() }} 人），建议不超过 6 人</template>
    </p>
  </div>
</template>

<style scoped>
.sub-title {
  font-size: var(--text-base);
  color: var(--text-secondary);
}

.npc-cards {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.npc-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md, 8px);
}

.npc-row {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 140px;
}

.field.narrow {
  min-width: 84px;
  max-width: 100px;
}

.label {
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.check {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-sm);
}

.textarea {
  resize: vertical;
}
</style>
