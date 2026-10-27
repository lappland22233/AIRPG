<script setup lang="ts">
import type { WorldDefinition } from "@/types";
const model = defineModel<WorldDefinition>({ required: true });
</script>

<template>
  <section class="combat-form" aria-label="战斗规则配置">
    <h2>战斗规则</h2>
    <label>行动顺序<select v-model="model.ruleset.combat.turnOrder" class="input"><option value="speed">敏捷优先</option><option value="initiative_roll">敏捷 + d20 先攻</option><option value="alternating">双方交替（我方先）</option></select></label>
    <label>每个角色每回合行动点<input v-model.number="model.ruleset.combat.actionPointsPerTurn" class="input" type="number" min="1" max="20" step="1" /></label>
    <p class="hint">攻击、技能与物品各消耗 1 AP。防御会用完剩余 AP，持续到本人下回合开始。</p>
    <label class="check"><input v-model="model.ruleset.combat.allowRetreat" type="checkbox" />允许撤退</label>
    <label class="check"><input v-model="model.ruleset.combat.allowSurrender" type="checkbox" />允许投降</label>
    <label class="check"><input v-model="model.ruleset.combat.deathEnabled" type="checkbox" />启用致死伤害</label>
    <p class="hint">关闭致死伤害时，零血角色会被击倒，战斗结束后恢复到 1 HP；投降与撤退均不发放胜利战利品。</p>
    <label>战利品领取<select v-model="model.ruleset.combat.lootRules" class="input"><option value="auto">自动领取</option><option value="prompt">整包确认</option><option value="manual">手动选择</option></select></label>
    <p class="hint">确认和手动模式下，未领战利品保留在原地点，稍后可以回来领取。</p>
  </section>
</template>

<style scoped>
.combat-form{display:grid;gap:16px;max-width:620px}.combat-form h2{font-size:var(--text-lg)}label{display:grid;gap:8px;font-size:var(--text-sm)}.check{display:flex;align-items:center;gap:8px}.input{width:100%}
</style>
