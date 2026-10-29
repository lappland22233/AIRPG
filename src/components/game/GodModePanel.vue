<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import { exportNormalSave, exportStoryPrompt } from "@/modules/god/god-export";
import type { WorldDefinition } from "@/types/world";

const game = useGameStore();
const { showError, showSuccess } = useToast();
const directives = ref("");
const worldJson = ref("");
const editingWorld = ref(false);
const busy = ref(false);
const factKind = ref<"add_location" | "add_npc" | "add_item">("add_npc");
const factName = ref("");
const factDescription = ref("");
const relationNpc = ref("");
const relationDimension = ref<"trust" | "hostility" | "respect" | "affection" | "favorability">("favorability");
const relationValue = ref(0);
const editCharacter = ref("");
const editKind = ref<"move_character" | "set_health" | "set_currency" | "set_inventory">("move_character");
const editLocation = ref("");
const editCurrency = ref("");
const editItem = ref("");
const editValue = ref(0);
const editQuest = ref("");
const editObjective = ref("");
const objectiveValue = ref(0);
const questOutcome = ref<"completed" | "failed" | "abandoned">("completed");
const selectedQuest = computed(() => game.activeQuests.find((quest) => quest.id === editQuest.value));

watch([() => game.world?.id, () => game.world?.godMode?.directives], ([, value]) => {
  directives.value = value ?? "";
}, { immediate: true });

async function setMode(enabled: boolean): Promise<void> {
  busy.value = true;
  try {
    const world = await game.getEditableWorld();
    world.godMode = { enabled, directives: directives.value.trim() };
    await game.updateWorldDefinition(world);
    showSuccess(enabled ? "God 模式已开启" : "已切换为普通模式，世界设定已保留");
  } catch (error) {
    showError((error as Error).message);
  } finally { busy.value = false; }
}

async function openWorldEditor(): Promise<void> {
  try {
    worldJson.value = JSON.stringify(await game.getEditableWorld(), null, 2);
    editingWorld.value = true;
  } catch (error) { showError((error as Error).message); }
}

async function applyWorld(): Promise<void> {
  busy.value = true;
  try {
    const world = JSON.parse(worldJson.value) as WorldDefinition;
    world.godMode = { enabled: true, directives: directives.value.trim() };
    await game.updateWorldDefinition(world);
    editingWorld.value = false;
    showSuccess("世界设定已保存并应用到当前游戏");
  } catch (error) { showError(`设定未保存：${(error as Error).message}`); }
  finally { busy.value = false; }
}

async function addFact(): Promise<void> {
  busy.value = true;
  try {
    await game.directWorld({ kind: factKind.value, name: factName.value, description: factDescription.value });
    factName.value = "";
    factDescription.value = "";
    showSuccess("设定已写入游戏并保存");
  } catch (error) { showError((error as Error).message); }
  finally { busy.value = false; }
}

async function setRelationship(): Promise<void> {
  if (!game.player) return;
  busy.value = true;
  try {
    await game.directWorld({ kind: "set_relationship", subjectId: relationNpc.value, targetId: game.player.id, dimension: relationDimension.value, value: Number(relationValue.value) });
    showSuccess("人物关系已更新");
  } catch (error) { showError((error as Error).message); }
  finally { busy.value = false; }
}

async function applyCharacterEdit(): Promise<void> {
  if (!editCharacter.value) return;
  busy.value = true;
  try {
    const characterId = editCharacter.value;
    if (editKind.value === "move_character") {
      await game.directWorld({ kind: "move_character", characterId, locationId: editLocation.value });
    } else if (editKind.value === "set_health") {
      await game.directWorld({ kind: "set_health", characterId, value: Number(editValue.value) });
    } else if (editKind.value === "set_currency") {
      await game.directWorld({ kind: "set_currency", characterId, currencyId: editCurrency.value, value: Number(editValue.value) });
    } else {
      await game.directWorld({ kind: "set_inventory", characterId, itemId: editItem.value, quantity: Number(editValue.value) });
    }
    showSuccess("人物状态已更新");
  } catch (error) { showError((error as Error).message); }
  finally { busy.value = false; }
}

async function applyQuestEdit(finish: boolean): Promise<void> {
  busy.value = true;
  try {
    if (finish) await game.directWorld({ kind: "finish_quest", questId: editQuest.value, outcome: questOutcome.value });
    else await game.directWorld({ kind: "set_quest_objective", questId: editQuest.value, objectiveId: editObjective.value, value: Number(objectiveValue.value) });
    showSuccess(finish ? "任务结果已应用" : "任务进度已更新");
  } catch (error) { showError((error as Error).message); }
  finally { busy.value = false; }
}

function download(filename: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function exportFile(kind: "save" | "prompt"): Promise<void> {
  if (!game.worldId || !game.timelineId) return;
  busy.value = true;
  try {
    if (directives.value.trim() !== (game.world?.godMode?.directives ?? "")) {
      throw new Error("请先保存当前剧情设定");
    }
    if (kind === "save") {
      const save = await exportNormalSave(game.worldId, game.timelineId);
      download("worldloom-normal-save.json", JSON.stringify(save, null, 2), "application/json");
      showSuccess("普通游戏存档已导出：保留当前进度和设定");
    } else {
      const prompt = await exportStoryPrompt(game.worldId, game.timelineId);
      download("worldloom-story-prompt.txt", prompt, "text/plain;charset=utf-8");
      showSuccess("剧情提示词已导出");
    }
  } catch (error) { showError((error as Error).message); }
  finally { busy.value = false; }
}
</script>

<template>
  <section class="god-panel" aria-label="God 模式">
    <h3>God 模式 <span v-if="game.world?.godMode?.enabled" class="chip chip-accent">已开启</span></h3>
    <p class="hint">主导剧情，随时设定世界与人物。玩家的设定优先，NPC 配合玩家的剧情请求。</p>
    <button v-if="!game.world?.godMode?.enabled" class="btn btn-sm" :disabled="busy || game.submitting || game.generating" @click="setMode(true)">开启 God 模式</button>
    <template v-else>
      <label class="label" for="god-directives">剧情与世界设定</label>
      <textarea id="god-directives" v-model="directives" class="input god-text" rows="5" :disabled="busy" placeholder="例如：城主是我的盟友；今晚的宴会和平举行。" />
      <p class="hint">文字设定对这个世界的所有时间线生效，回档不会撤销。</p>
      <div class="god-actions">
        <button class="btn btn-primary btn-sm" :disabled="busy || game.submitting || game.generating" @click="setMode(true)">保存设定</button>
        <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating" @click="setMode(false)">切换普通模式</button>
      </div>
      <details>
        <summary>直接设定人物、地点和物品</summary>
        <p class="hint">新增地点与当前位置相连，人物出现在当前位置；物品先加入世界定义。</p>
        <label class="label" for="god-fact-kind">设定类型</label>
        <select id="god-fact-kind" v-model="factKind" class="select">
          <option value="add_npc">新增人物</option>
          <option value="add_location">新增地点</option>
          <option value="add_item">新增物品</option>
        </select>
        <label class="label" for="god-fact-name">名称</label>
        <input id="god-fact-name" v-model="factName" class="input" />
        <label class="label" for="god-fact-description">描述</label>
        <textarea id="god-fact-description" v-model="factDescription" class="input god-text" rows="2" />
        <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating || !factName.trim()" @click="addFact">应用新设定</button>
        <label class="label" for="god-relation-npc">人物对玩家的关系</label>
        <select id="god-relation-npc" v-model="relationNpc" class="select">
          <option value="">选择人物</option>
          <option v-for="character in game.characters.filter(c => c.kind === 'npc')" :key="character.id" :value="character.id">{{ character.name }}</option>
        </select>
        <label class="label" for="god-relation-dimension">关系类型</label>
        <select id="god-relation-dimension" v-model="relationDimension" class="select">
          <option value="favorability">好感度</option><option value="trust">信任</option><option value="hostility">敌意</option><option value="respect">尊重</option><option value="affection">亲近</option>
        </select>
        <label class="label" for="god-relation-value">关系数值（-100 至 100）</label>
        <input id="god-relation-value" v-model.number="relationValue" class="input" type="number" min="-100" max="100" />
        <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating || !relationNpc" @click="setRelationship">应用人物关系</button>
      </details>
      <details>
        <summary>改写人物状态</summary>
        <p class="hint">为人物指定地点、生命、货币或背包数量，改动会保存在当前时间线。</p>
        <label class="label" for="god-edit-character">选择人物</label>
        <select id="god-edit-character" v-model="editCharacter" class="select">
          <option value="">选择人物</option>
          <option v-for="character in game.characters" :key="character.id" :value="character.id">{{ character.name }}</option>
        </select>
        <label class="label" for="god-edit-kind">改写内容</label>
        <select id="god-edit-kind" v-model="editKind" class="select">
          <option value="move_character">所在地点</option>
          <option value="set_health">生命值</option>
          <option value="set_currency">持有货币</option>
          <option value="set_inventory">持有物品数量</option>
        </select>
        <template v-if="editKind === 'move_character'">
          <label class="label" for="god-edit-location">目标地点</label>
          <select id="god-edit-location" v-model="editLocation" class="select">
            <option value="">选择地点</option>
            <option v-for="location in game.world?.locations ?? []" :key="location.id" :value="location.id">{{ location.name }}</option>
          </select>
        </template>
        <template v-else>
          <template v-if="editKind === 'set_currency'">
            <label class="label" for="god-edit-currency">货币</label>
            <select id="god-edit-currency" v-model="editCurrency" class="select">
              <option value="">选择货币</option>
              <option v-for="currency in game.world?.currencies ?? []" :key="currency.id" :value="currency.id">{{ currency.name }}</option>
            </select>
          </template>
          <template v-if="editKind === 'set_inventory'">
            <label class="label" for="god-edit-item">物品</label>
            <select id="god-edit-item" v-model="editItem" class="select">
              <option value="">选择物品</option>
              <option v-for="item in game.world?.items ?? []" :key="item.id" :value="item.id">{{ item.name }}</option>
            </select>
          </template>
          <label class="label" for="god-edit-value">设定数值</label>
          <input id="god-edit-value" v-model.number="editValue" class="input" type="number" min="0" step="1" />
        </template>
        <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating || !editCharacter" @click="applyCharacterEdit">应用人物状态</button>
      </details>
      <details>
        <summary>改写任务进度</summary>
        <label class="label" for="god-edit-quest">进行中的任务</label>
        <select id="god-edit-quest" v-model="editQuest" class="select" @change="editObjective = ''">
          <option value="">选择任务</option>
          <option v-for="quest in game.activeQuests" :key="quest.id" :value="quest.id">{{ quest.title }}</option>
        </select>
        <template v-if="selectedQuest">
          <label class="label" for="god-edit-objective">任务目标</label>
          <select id="god-edit-objective" v-model="editObjective" class="select">
            <option value="">选择目标</option>
            <option v-for="objective in selectedQuest.objectives" :key="objective.objectiveId" :value="objective.objectiveId">{{ objective.description }}（{{ objective.current }}/{{ objective.required }}）</option>
          </select>
          <label class="label" for="god-objective-value">目标进度</label>
          <input id="god-objective-value" v-model.number="objectiveValue" class="input" type="number" min="0" step="1" />
          <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating || !editObjective" @click="applyQuestEdit(false)">应用任务进度</button>
          <label class="label" for="god-quest-outcome">任务结果</label>
          <select id="god-quest-outcome" v-model="questOutcome" class="select">
            <option value="completed">完成并结算奖励</option><option value="failed">失败</option><option value="abandoned">放弃</option>
          </select>
          <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating" @click="applyQuestEdit(true)">应用任务结果</button>
        </template>
      </details>
      <details>
        <summary>编辑世界背景与剧情（JSON）</summary>
        <p class="hint">可以修改世界背景、世界观和剧情；为了保持现有进度可恢复，角色、物品、任务及规则结构不能在这里直接改动。</p>
        <button v-if="!editingWorld" class="btn btn-sm" :disabled="busy" @click="openWorldEditor">打开世界设定</button>
        <template v-else>
          <label class="label" for="god-world-json">世界背景与剧情 JSON</label>
          <textarea id="god-world-json" v-model="worldJson" class="input god-json" rows="12" spellcheck="false" />
          <div class="god-actions">
            <button class="btn btn-sm btn-primary" :disabled="busy || game.submitting || game.generating" @click="applyWorld">应用世界设定</button>
            <button class="btn btn-sm" @click="editingWorld = false">取消</button>
          </div>
        </template>
      </details>
      <div class="god-actions">
        <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating" @click="exportFile('save')">导出普通游戏存档</button>
        <button class="btn btn-sm" :disabled="busy || game.submitting || game.generating" @click="exportFile('prompt')">导出剧情提示词</button>
      </div>
      <p class="hint">普通存档保留设定和进度并关闭 God 模式；提示词包含世界、当前状态、长期记忆、历史摘要和近期剧情。</p>
    </template>
  </section>
</template>

<style scoped>
.god-panel { display: flex; flex-direction: column; gap: var(--space-2); margin-top: var(--space-4); padding-top: var(--space-3); border-top: 1px solid var(--color-border); }
.god-panel h3 { margin: 0; }
.god-text, .god-json { width: 100%; resize: vertical; }
.god-json { font-family: monospace; }
.god-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.god-panel details { display: flex; }
.god-panel summary { cursor: pointer; }
</style>
