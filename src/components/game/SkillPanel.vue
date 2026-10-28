<script setup lang="ts">
import { computed, reactive, useId, watchEffect } from "vue";
import { Sparkles } from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { useToast } from "@/app/composables/useToast";
import type { SkillDefinition } from "@/types";

const props = withDefaults(defineProps<{ combat?: boolean }>(), { combat: false });
const game = useGameStore();
const { showError } = useToast();
const prefix = useId();
const targets = reactive<Record<string, string>>({});
const trainableSkills = computed(() => (game.world?.skills ?? []).filter((skill) => {
  const level = game.player?.skills.find((learned) => learned.skillId === skill.id)?.level ?? 0;
  return skill.trainable && skill.type === "active" && level < skill.maxLevel;
}));
const busy = computed(() => game.submitting || game.generating);
const canActInCombat = computed(() => game.inCombat && game.combatActor?.id === game.player?.id
  && (game.combat?.participants.find((participant) => participant.characterId === game.player?.id)?.actionPoints ?? 0) > 0);
watchEffect(() => {
  for (const skill of game.playerSkills) {
    const candidates = game.skillTargets(skill.target);
    if (!candidates.some((candidate) => candidate.id === targets[skill.definition.id])) targets[skill.definition.id] = candidates[0]?.id ?? "";
  }
});
function describe(skill: SkillDefinition): string {
  const parts = skill.effects?.map((effect) => ({
    heal: "恢复生命", damage: "造成伤害", restoreMp: "恢复魔力", restoreStamina: "恢复体力",
    addStatus: "施加状态", removeStatus: "移除状态", attributeBonus: "属性变化", custom: "自定义效果",
  })[effect.kind]) ?? [];
  if (skill.damageMultiplier) parts.unshift(`攻击倍率 ${skill.damageMultiplier}`);
  return parts.join(" · ") || "尚无可结算效果";
}
async function useSkill(skillId: string): Promise<void> {
  const targetId = targets[skillId];
  const result = props.combat
    ? await game.combatAct("skill", { skillId, targetId })
    : await game.submitAction("use_skill", { skillId }, targetId ? [targetId] : []);
  if (!result.ok) showError(result.error ?? "技能使用失败");
}
async function trainSkill(skillId: string): Promise<void> {
  const result = await game.submitAction("train_skill", { skillId });
  if (!result.ok) showError(result.error ?? "技能训练失败");
}
async function claimInitialSkills(): Promise<void> {
  const result = await game.submitAction("learn_initial_skills");
  if (!result.ok) showError(result.error ?? "技能领取失败");
}
</script>

<template>
  <section class="skill-panel" aria-label="已学技能">
    <h2><Sparkles :size="17" /> 技能</h2>
    <p class="hint">冷却按本人成功行动推进。冷却 1 表示施放后还需完成一次其他行动。</p>
    <button v-if="!combat && game.learnableInitialSkills.length" class="btn btn-sm" :disabled="busy || game.inCombat" @click="claimInitialSkills">领取初始技能（{{ game.learnableInitialSkills.length }}）</button>
    <section v-if="!combat && trainableSkills.length" class="training">
      <p class="hint">自由训练由世界作者开放；每次消耗一次行动，不消耗资源。</p>
      <button v-for="skill in trainableSkills" :key="skill.id" class="btn btn-sm" :disabled="busy || game.inCombat" @click="trainSkill(skill.id)">
        {{ game.player?.skills.some((learned) => learned.skillId === skill.id) ? '提升' : '学习' }} {{ skill.name }}
      </button>
    </section>
    <article v-for="skill in game.playerSkills" :key="skill.definition.id" class="skill-card">
      <header><strong>{{ skill.definition.name }}</strong><span class="chip">Lv{{ skill.learned.level }}</span></header>
      <p>{{ skill.definition.description }}</p>
      <p class="hint">{{ describe(skill.definition) }}</p>
      <div class="skill-meta"><span>{{ skill.resource ? `${skill.resource === 'mp' ? '魔力' : '体力'} ${skill.cost}` : '无资源消耗' }}</span><span>冷却剩余 {{ skill.cooldownRemaining }} 次行动</span></div>
      <label v-if="skill.target !== 'self'" class="target-label" :for="`${prefix}-${skill.definition.id}`">目标
        <select :id="`${prefix}-${skill.definition.id}`" v-model="targets[skill.definition.id]" class="input" :disabled="busy || (!combat && game.inCombat)">
          <option v-for="target in game.skillTargets(skill.target)" :key="target.id" :value="target.id">{{ target.name }} · HP {{ target.hp }}/{{ target.maxHp }}</option>
          <option v-if="!game.skillTargets(skill.target).length" value="">没有可用目标</option>
        </select>
      </label>
      <p v-if="!skill.available" class="hint" role="status">{{ skill.reason }}</p>
      <p v-else-if="!combat && game.inCombat" class="hint">战斗中请在战斗页面使用技能。</p>
      <button class="btn btn-sm" :disabled="busy || !skill.available || !targets[skill.definition.id] || (!combat && game.inCombat) || (combat && !canActInCombat)" @click="useSkill(skill.definition.id)">{{ combat ? '施放 · 1 AP' : '使用技能' }}</button>
    </article>
    <p v-if="!game.playerSkills.length" class="hint">尚未学会技能。世界作者可以在世界编辑器配置初始技能。</p>
  </section>
</template>

<style scoped>
.skill-panel{display:grid;gap:12px}.training{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.skill-panel h2,.skill-card header{display:flex;align-items:center;gap:8px}.skill-panel h2{font-size:var(--text-lg)}.skill-card{display:grid;gap:10px;padding:14px;border:1px solid var(--border-subtle);border-radius:10px;background:var(--bg-inset)}.skill-card p{font-size:var(--text-sm);line-height:1.65}.skill-meta{display:flex;flex-wrap:wrap;gap:12px;font-size:var(--text-xs);color:var(--text-secondary)}.target-label{display:grid;gap:6px;font-size:var(--text-xs)}.skill-card .btn{justify-self:start}
</style>
