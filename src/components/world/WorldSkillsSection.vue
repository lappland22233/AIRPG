<script setup lang="ts">
import { Plus, Trash2 } from "@lucide/vue";
import { uuid } from "@/utils/uuid";
import type { RuleEffect, SkillDefinition, WorldDefinition } from "@/types";

const model = defineModel<WorldDefinition>({ required: true });
type EditableEffect = Exclude<RuleEffect["kind"], "custom">;
const effectKinds: Array<{ value: EditableEffect; label: string }> = [
  { value: "heal", label: "治疗" }, { value: "damage", label: "伤害" },
  { value: "restoreMp", label: "恢复魔力" }, { value: "restoreStamina", label: "恢复体力" },
  { value: "addStatus", label: "施加状态" }, { value: "removeStatus", label: "移除状态" },
  { value: "attributeBonus", label: "临时属性" },
];
function addSkill(): void {
  model.value.skills.push({ id: uuid(), name: "新技能", description: "", type: "active", target: "self", maxLevel: 1, cooldownTurns: 0, effects: [{ kind: "heal", amount: 10 }] });
}
function removeSkill(skillId: string): void {
  model.value.skills = model.value.skills.filter((skill) => skill.id !== skillId);
  model.value.initialSkills = model.value.initialSkills?.filter((entry) => entry.skillId !== skillId);
}
function isInitial(skillId: string): boolean {
  return model.value.initialSkills?.some((entry) => entry.skillId === skillId) ?? false;
}
function unsupportedInitial(skill: SkillDefinition): boolean {
  return skill.type !== "active" || (skill.damageMultiplier === undefined && !(skill.effects?.length)) ||
    !!skill.effects?.some((effect) => effect.kind === "custom" || effect.kind === "attributeBonus" && !effect.temporary);
}
function setInitial(skill: SkillDefinition, checked: boolean): void {
  model.value.initialSkills ??= [];
  model.value.initialSkills = model.value.initialSkills.filter((entry) => entry.skillId !== skill.id);
  if (checked) model.value.initialSkills.push({ skillId: skill.id, level: 1 });
}
function setCost(skill: SkillDefinition, value: string): void {
  if (!skill.cost) return;
  const trimmed = value.trim();
  skill.cost.amount = trimmed !== "" && Number.isFinite(Number(trimmed)) ? Number(trimmed) : trimmed;
}
function setDamageMultiplier(skill: SkillDefinition, value: string): void {
  skill.damageMultiplier = value.trim() || undefined;
}
function toggleCost(skill: SkillDefinition, checked: boolean): void {
  skill.cost = checked ? { resource: "mp", amount: 1 } : undefined;
}
function createEffect(kind: RuleEffect["kind"]): RuleEffect {
  if (kind === "addStatus") return { kind, effectId: "new-status", durationTurns: 2 };
  if (kind === "removeStatus") return { kind, effectId: "new-status" };
  if (kind === "attributeBonus") return { kind, attribute: model.value.attributeDefinitions[0]?.id ?? "strength", amount: 1, temporary: true, durationTurns: 2 };
  if (kind === "custom") return { kind, effectId: "", params: {} };
  return { kind, amount: 10 };
}
function replaceEffect(skill: SkillDefinition, index: number, kind: RuleEffect["kind"]): void {
  const recipient = skill.effects![index].recipient;
  skill.effects![index] = { ...createEffect(kind), ...(recipient !== undefined ? { recipient } : {}) };
}
function effectKind(event: Event): RuleEffect["kind"] {
  return (event.target as HTMLSelectElement).value as RuleEffect["kind"];
}
function targetOf(skill: SkillDefinition): "self" | "ally" | "enemy" | "any" {
  return skill.target ?? (skill.damageMultiplier || skill.effects?.some((effect) => effect.kind === "damage") ? "enemy" : "self");
}
function setTarget(skill: SkillDefinition, event: Event): void {
  skill.target = (event.target as HTMLSelectElement).value as "self" | "ally" | "enemy" | "any";
}
</script>

<template>
  <section class="skills-form" aria-label="技能配置">
    <h2>主动技能与初始技能</h2>
    <p class="hint">费用与效果量可填写数字或公式，公式支持角色等级 level、技能等级 skillLevel 与角色属性。被动和自定义效果暂不可施放。</p>
    <article v-for="skill in model.skills" :key="skill.id" class="skill-editor">
      <header><h3>{{ skill.name || '未命名技能' }}</h3><button class="btn btn-ghost btn-icon btn-sm" :aria-label="`删除技能${skill.name}`" @click="removeSkill(skill.id)"><Trash2 :size="15" /></button></header>
      <div class="field-grid">
        <label>技能名称<input v-model="skill.name" class="input" /></label>
        <label>最高等级<input v-model.number="skill.maxLevel" class="input" type="number" min="1" /></label>
        <label>目标<select :value="targetOf(skill)" class="input" @change="setTarget(skill, $event)"><option value="self">自己</option><option value="ally">自己或同地点队友</option><option value="enemy">敌人（战斗中）</option><option value="any">任意同地点角色</option></select></label>
        <label>冷却次数<input v-model.number="skill.cooldownTurns" class="input" type="number" min="0" step="1" /></label>
      </div>
      <label>说明<textarea v-model="skill.description" class="input" rows="2" /></label>
      <p v-if="skill.type === 'passive'" class="hint">此技能为被动类型，目前只保留定义，不能主动施放。</p>
      <label class="check"><input type="checkbox" :checked="isInitial(skill.id)" :disabled="unsupportedInitial(skill) && !isInitial(skill.id)" @change="setInitial(skill, ($event.target as HTMLInputElement).checked)" />开局学会（1 级）</label>
      <p v-if="unsupportedInitial(skill)" class="hint">请先配置可执行的主动技能效果，才能设为初始技能。</p>
      <label class="check"><input v-model="skill.trainable" type="checkbox" :disabled="skill.type !== 'active'" />允许自由学习和逐级提升（无资源消耗，每次消耗一次行动）</label>
      <label class="check"><input type="checkbox" :checked="!!skill.cost" @change="toggleCost(skill, ($event.target as HTMLInputElement).checked)" />消耗资源</label>
      <div v-if="skill.cost" class="field-grid">
        <label>资源<select v-model="skill.cost.resource" class="input"><option value="mp">魔力</option><option value="stamina">体力</option></select></label>
        <label>消耗量或公式<input class="input" :value="skill.cost.amount" @input="setCost(skill, ($event.target as HTMLInputElement).value)" /></label>
      </div>
      <label>普通攻击伤害倍率（留空则仅执行下方效果）<input :value="skill.damageMultiplier ?? ''" class="input" placeholder="例如 1.5 或 1 + 0.1 * skillLevel" @input="setDamageMultiplier(skill, ($event.target as HTMLInputElement).value)" /></label>
      <p v-if="skill.damageMultiplier" class="hint">倍率攻击未命中时不会触发目标效果，施法者效果仍会生效。</p>
      <div class="effect-list">
        <h4>效果</h4>
        <div v-for="(effect, index) in skill.effects" :key="index" class="effect-editor">
          <label>效果对象<select :value="effect.recipient ?? 'target'" class="input" @change="effect.recipient = ($event.target as HTMLSelectElement).value as 'target' | 'self'"><option value="target">所选目标</option><option value="self">施法者</option></select></label>
          <label>效果类型<select class="input" :value="effect.kind" @change="replaceEffect(skill, index, effectKind($event))"><option v-for="kind in effectKinds" :key="kind.value" :value="kind.value">{{ kind.label }}</option><option v-if="effect.kind === 'custom'" value="custom">自定义（暂不支持）</option></select></label>
          <label v-if="effect.kind === 'attributeBonus'">属性变化量<input v-model.number="effect.amount" class="input" type="number" /></label>
          <label v-else-if="'amount' in effect">效果量或公式<input v-model="effect.amount" class="input" /></label>
          <label v-if="effect.kind === 'addStatus' || effect.kind === 'removeStatus'">状态标识<input v-model="effect.effectId" class="input" /></label>
          <label v-if="effect.kind === 'attributeBonus'">属性<select v-model="effect.attribute" class="input"><option v-for="attribute in model.attributeDefinitions" :key="attribute.id" :value="attribute.id">{{ attribute.name }}</option></select></label>
          <label v-if="effect.kind === 'addStatus' || effect.kind === 'attributeBonus'">持续行动次数<input v-model.number="effect.durationTurns" class="input" type="number" min="1" step="1" /></label>
          <p v-if="effect.kind === 'custom'" class="hint">保留原自定义效果；当前版本不能执行。</p>
          <button class="btn btn-ghost btn-sm" :aria-label="`删除${skill.name}的第${index + 1}个效果`" @click="skill.effects?.splice(index, 1)">删除效果</button>
        </div>
        <button class="btn btn-sm" @click="(skill.effects ??= []).push(createEffect('heal'))"><Plus :size="14" />添加效果</button>
      </div>
    </article>
    <button class="btn btn-sm" @click="addSkill"><Plus :size="14" />添加主动技能</button>
    <p class="hint">初始技能在创建角色时生效。已有角色可以在角色页显式领取尚未获得的初始技能。</p>
  </section>
</template>

<style scoped>
.skills-form{display:grid;gap:18px}.skills-form h2{font-size:var(--text-lg)}.skill-editor{display:grid;gap:14px;border:1px solid var(--border-subtle);border-radius:12px;padding:18px}.skill-editor header{display:flex;align-items:center;justify-content:space-between;gap:12px}.skill-editor h3{font-size:var(--text-base)}label{display:grid;gap:7px;font-size:var(--text-sm)}.check{display:flex;align-items:center;gap:8px}.field-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.effect-list{display:grid;gap:10px}.effect-editor{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding:12px;border-radius:8px;background:var(--bg-inset)}.effect-editor .btn{justify-self:start}.input{width:100%;min-width:0}@media(max-width:600px){.field-grid,.effect-editor{grid-template-columns:1fr}}
</style>
