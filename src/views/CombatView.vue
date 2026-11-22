<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { Swords, Shield, Heart, Backpack, Flag, ArrowLeft } from '@lucide/vue';
import { useGameStore } from '@/app/stores/game';
import { routeTimeline } from '@/app/timeline-route';
import { useToast } from '@/app/composables/useToast';
import SkillPanel from '@/components/game/SkillPanel.vue';
import LootPanel from '@/components/game/LootPanel.vue';
const game = useGameStore();
const route = useRoute();
const router = useRouter();
const { showError } = useToast();
const selectedTarget = ref('');
const tab = ref<'attack' | 'skills' | 'items'>('attack');
const busy = computed(() => game.submitting || game.generating);
const canAct = computed(() => !busy.value && game.inCombat && remainingAp.value > 0 && game.player?.alive && game.player.hp > 0 && game.player.actionState !== 'incapacitated' && game.combatActor?.id === game.player?.id);
const foes = computed(() => game.combatOrder.filter(p => p.side === 'enemy'));
const allies = computed(() => game.combatOrder.filter(p => p.side === 'party'));
const items = computed(() => (game.player?.inventory ?? []).flatMap(slot => {
  const def = game.world?.items.find(i => i.id === slot.itemId);
  return def?.consumable && slot.quantity > 0 ? [{ slot, def }] : [];
}));
const battleEntries = computed(() => game.entries.filter(e => e.eventTypes?.some(t => ['COMBAT_STARTED', 'COMBAT_ENDED', 'COMBAT_ACTION_TAKEN', 'DAMAGE_APPLIED'].includes(t))).slice(-8));
const outcome = computed(() => ({ won: '战斗胜利', lost: '战斗失利', fled: '已撤离战场', surrendered: '已投降', ended: '战斗结束', active: '战斗进行中' })[game.combat?.status ?? 'ended']);
const remainingAp = computed(() => game.combat?.participants.find(p => p.characterId === game.player?.id)?.actionPoints ?? 0);
const isSparring = computed(() => game.combat?.mode === 'sparring' || (!game.combat?.mode && game.world?.ruleset.combat.deathEnabled === false));
watch(() => game.combatEnemies.map(e => e.id), ids => { if (!ids.includes(selectedTarget.value)) selectedTarget.value = ids[0] ?? ''; }, { immediate: true });
watch([() => route.params.worldId, () => route.query.timeline], ([id]) => {
  if (typeof id === 'string') void game.ensureGame(id, routeTimeline(route, id));
}, { immediate: true });
async function act(kind: 'attack' | 'precise_attack' | 'power_attack' | 'wait' | 'defend' | 'item' | 'flee' | 'surrender', payload: { targetId?: string; itemId?: string } = {}) {
  if (!canAct.value) return;
  const runtime = game.getRuntime();
  const result = await game.combatAct(kind, payload);
  if (runtime !== game.getRuntime()) return;
  if (!result.ok) showError(result.error ?? '行动失败');
}
function onTabKey(event: KeyboardEvent) {
  const tabs = ['attack', 'skills', 'items'] as const;
  const current = tabs.indexOf(tab.value);
  const next = event.key === 'ArrowRight' ? (current + 1) % tabs.length : event.key === 'ArrowLeft' ? (current + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
  if (next < 0) return;
  event.preventDefault();
  tab.value = tabs[next];
  (event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
}
function leave() {
  router.push({
    name: 'game',
    params: { worldId: route.params.worldId },
    query: route.query.timeline ? { timeline: route.query.timeline } : undefined,
  });
}
function hpPercent(hp: number, max: number) { return Math.max(0, Math.min(100, hp / Math.max(1, max) * 100)); }
</script>

<template>
  <div class="battle-view" aria-labelledby="battle-title">
    <header class="battle-heading">
      <div><span class="eyebrow">{{ game.combat?.mode === 'sparring' ? '点到为止的比试' : game.combat?.mode === 'lethal' ? '生死战' : '遵循世界规则' }} · {{ game.playerLocation?.name ?? '战场' }}</span><h1 id="battle-title"><Swords :size="25" /> {{ outcome }}</h1></div>
      <div class="round-badge" v-if="game.combat">第 {{ game.combat.round }} 轮<span>{{ game.inCombat ? `${game.combatActor?.name ?? '—'}的回合` : '结算完成' }}</span></div>
    </header>
    <div v-if="!game.isReady" class="empty-state" role="status">{{ game.error ?? "正在恢复战斗…" }}</div>
    <template v-else-if="game.combat">
      <section class="initiative" aria-label="行动顺序">
        <span class="initiative-label">行动顺序</span>
        <span v-for="(row, i) in game.combatOrder" :key="row.id" class="initiative-entry" :class="{ current: row.current && game.inCombat, dead: row.dead }"><b>{{ i + 1 }}</b>{{ row.name }}</span>
      </section>
      <div class="battle-layout">
        <section class="battle-field" aria-label="战场">
          <div class="side-label">对手 <span>选择一个存活目标</span></div>
          <div class="combatants">
            <button v-for="enemy in foes" :key="enemy.id" class="combatant enemy" :class="{ selected: selectedTarget === enemy.id, defeated: enemy.dead }" :disabled="enemy.dead || !game.inCombat || busy" :aria-pressed="selectedTarget === enemy.id" @click="selectedTarget = enemy.id">
              <span class="combatant-avatar"><Swords :size="25" /></span><span class="combatant-name">{{ enemy.name }}</span><span class="health-number">{{ enemy.hp }} / {{ enemy.maxHp }} HP</span><span class="health-track"><span :style="{ width: hpPercent(enemy.hp, enemy.maxHp) + '%' }" /></span><span class="combatant-status">{{ enemy.dead ? '已倒下' : selectedTarget === enemy.id ? '当前目标' : '点击选择' }}</span>
            </button>
          </div>
          <div class="battle-divider"><Swords :size="18" /><span>保持阵型，决定你的下一步</span></div>
          <div class="side-label">我方 <span>队友依行动顺序自动出手</span></div>
          <div class="combatants">
            <article v-for="ally in allies" :key="ally.id" class="combatant ally" :class="{ defeated: ally.dead }">
              <span class="combatant-avatar"><Shield :size="25" /></span><span class="combatant-name">{{ ally.name }} <small v-if="ally.id === game.player?.id">你</small></span><span class="health-number">{{ ally.hp }} / {{ ally.maxHp }} HP</span><span class="health-track"><span :style="{ width: hpPercent(ally.hp, ally.maxHp) + '%' }" /></span><span class="combatant-status">{{ ally.dead ? '已倒下' : ally.guarding ? '防御中' : ally.current && game.inCombat ? '等待指令' : '就位' }}</span>
            </article>
          </div>
        </section>
        <aside class="battle-command panel" aria-label="战斗指令">
          <template v-if="game.inCombat">
            <span class="eyebrow">YOUR MOVE</span><h2>{{ busy ? '正在结算…' : '由你下令' }}</h2>
            <p class="hint">攻击、技能与物品各消耗 1 AP；防御会用完剩余 AP。探索、交易与换装将在战斗结束后恢复。</p>
            <p class="action-points" role="status">剩余行动点 {{ remainingAp }} / {{ game.world?.ruleset.combat.actionPointsPerTurn ?? 1 }} AP</p>
            <div class="player-resources" v-if="game.player"><span><Heart :size="14" />{{ game.player.hp }}/{{ game.player.maxHp }}</span><span>MP {{ game.player.mp }}</span><span>体力 {{ game.player.stamina }}</span></div>
            <div class="command-tabs" role="tablist" aria-label="指令分类" @keydown="onTabKey"><button id="combat-tab-attack" role="tab" aria-controls="combat-commands" :tabindex="tab === 'attack' ? 0 : -1" :aria-selected="tab === 'attack'" @click="tab = 'attack'">战术行动</button><button id="combat-tab-skills" role="tab" aria-controls="combat-commands" :tabindex="tab === 'skills' ? 0 : -1" :aria-selected="tab === 'skills'" @click="tab = 'skills'">技能 {{ game.playerSkills.length }}</button><button id="combat-tab-items" role="tab" aria-controls="combat-commands" :tabindex="tab === 'items' ? 0 : -1" :aria-selected="tab === 'items'" @click="tab = 'items'"><Backpack :size="15" />物品 {{ items.length }}</button></div>
            <div id="combat-commands" role="tabpanel" :aria-labelledby="`combat-tab-${tab}`">
            <div v-if="tab === 'attack'" class="commands">
              <button class="btn btn-primary attack-button" :disabled="!canAct || !selectedTarget" @click="act('attack', { targetId: selectedTarget })"><Swords :size="18" />攻击 {{ game.combatEnemies.find(e => e.id === selectedTarget)?.name ?? '目标' }} <small>1 AP</small></button>
              <button class="btn" :disabled="!canAct || !selectedTarget" @click="act('precise_attack', { targetId: selectedTarget })">精确攻击 <small>命中 +15，伤害 ×0.75 · 1 AP</small></button>
              <button class="btn" :disabled="!canAct || !selectedTarget" @click="act('power_attack', { targetId: selectedTarget })">强力攻击 <small>命中 −15，伤害 ×1.5 · 1 AP</small></button>
              <button class="btn" :disabled="!canAct" @click="act('defend')"><Shield :size="17" />防御 <small>至本人下回合前伤害减半</small></button>
              <button class="btn" :disabled="!canAct" @click="act('wait')">结束回合 <small>放弃剩余行动点</small></button>
              <button v-if="game.world?.ruleset.combat.allowRetreat" class="btn btn-ghost" :disabled="!canAct" @click="act('flee')"><Flag :size="17" />撤离战斗</button>
              <p v-else class="hint">当前世界规则禁止撤退。</p>
              <button v-if="game.world?.ruleset.combat.allowSurrender" class="btn btn-ghost" :disabled="!canAct" @click="act('surrender')"><Flag :size="17" />投降 <small>无胜利奖励</small></button>
            </div>
            <SkillPanel v-else-if="tab === 'skills'" combat />
            <div v-else class="commands"><button v-for="item in items" :key="item.slot.itemId" class="btn item-command" :disabled="!canAct" @click="act('item', { itemId: item.slot.itemId })"><span>{{ item.def.name }} ×{{ item.slot.quantity }}</span><small>使用并消耗 1 AP</small></button><p v-if="!items.length" class="hint">没有可使用的消耗品。</p></div>
            </div>
            <p v-if="game.lastError" class="battle-error" role="alert">{{ game.lastError }}</p>
          </template>
          <template v-else><span class="eyebrow">ENCOUNTER RESOLVED</span><h2>{{ outcome }}</h2><p class="hint">战斗结果已写入存档。你可以回到冒险查看状态与后续发展。</p><p v-if="isSparring" class="hint">本场被击倒的角色已恢复到 1 HP，可以继续行动。</p><LootPanel /><button class="btn btn-primary" :disabled="busy" @click="leave"><ArrowLeft :size="17" />返回冒险</button></template>
        </aside>
      </div>
      <section class="battle-log panel" aria-label="战斗记录"><h2>战况记录</h2><p v-if="!battleEntries.length" class="hint">交锋即将开始。</p><article v-for="entry in battleEntries" :key="entry.id"><span>回合 {{ entry.turnId }}</span><p>{{ entry.narration }}</p></article></section>
    </template>
    <section v-else class="panel empty-state"><h2>当前没有战斗</h2><p>从冒险页面选择在场对手发起交战。</p><button class="btn" @click="leave">返回冒险</button></section>
  </div>
</template>

<style scoped>
.battle-view{max-width:1320px;margin:auto;padding:clamp(20px,4vw,48px);display:grid;gap:24px}.battle-heading{display:flex;align-items:center;justify-content:space-between;gap:16px}.eyebrow{font-size:11px;letter-spacing:.15em;color:var(--text-muted)}h1{display:flex;align-items:center;gap:12px;margin-top:8px;font-size:clamp(24px,3vw,36px)}.round-badge{text-align:right;font-size:22px;font-weight:600}.round-badge span{display:block;font-size:12px;color:var(--text-muted);margin-top:4px}.initiative{display:flex;gap:8px;align-items:center;overflow-x:auto;padding:12px 0;border-top:1px solid var(--border-subtle);border-bottom:1px solid var(--border-subtle)}.initiative-label{font-size:12px;color:var(--text-muted);white-space:nowrap;margin-right:12px}.initiative-entry{display:flex;align-items:center;gap:8px;white-space:nowrap;padding:8px 12px;border-radius:8px;font-size:12px;background:var(--bg-inset)}.initiative-entry b{opacity:.4}.initiative-entry.current{box-shadow:inset 0 0 0 1px var(--accent);color:var(--accent)}.dead{opacity:.35;text-decoration:line-through}.battle-layout{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:28px}.battle-field{padding:24px;border:1px solid var(--border-subtle);border-radius:16px;background:radial-gradient(ellipse at top,rgba(157,75,59,.1),transparent 70%)}.side-label{display:flex;gap:12px;align-items:center;font-size:14px;font-weight:600;margin-bottom:18px}.side-label span{font-size:11px;font-weight:400;color:var(--text-muted)}.combatants{display:flex;gap:14px;flex-wrap:wrap}.combatant{font:inherit;display:flex;flex-direction:column;align-items:center;gap:9px;flex:1;min-width:130px;max-width:220px;padding:22px 18px;background:var(--bg-raised);color:var(--text-primary);border:1px solid var(--border-subtle);border-radius:12px;text-align:center;transition:transform .15s,border-color .15s}.enemy{cursor:pointer}.enemy:not(:disabled):hover{transform:translateY(-3px)}.enemy.selected{border-color:#c46e59;box-shadow:0 0 0 2px rgba(196,110,89,.15)}.combatant-avatar{display:grid;place-items:center;width:54px;height:54px;border-radius:50%;background:rgba(196,110,89,.12);color:#c46e59}.ally .combatant-avatar{background:rgba(102,158,140,.12);color:#669e8c}.combatant-name{font-size:15px;font-weight:600}.combatant-name small{color:var(--text-muted);font-size:10px}.health-number{font-family:var(--font-mono);font-size:11px;color:var(--text-muted)}.health-track{display:block;height:5px;border-radius:4px;background:var(--bg-inset);width:100%;overflow:hidden}.health-track>span{display:block;height:100%;background:#c46e59;transition:width .3s}.ally .health-track>span{background:#669e8c}.combatant-status{font-size:10px;color:var(--text-muted)}.defeated{opacity:.45}.battle-divider{display:flex;align-items:center;justify-content:center;gap:10px;color:var(--text-muted);font-size:11px;padding:26px 0}.battle-command{align-self:start;padding:24px;display:flex;flex-direction:column;gap:16px}.battle-command h2,.battle-log h2{font-size:19px}.battle-command .hint{font-size:12px;line-height:1.8}.player-resources{display:flex;justify-content:space-between;font-size:11px;gap:10px}.player-resources span{display:flex;align-items:center;gap:4px}.command-tabs{display:flex;border-bottom:1px solid var(--border-subtle)}.command-tabs button{display:flex;align-items:center;justify-content:center;gap:5px;flex:1;padding:12px 0;border:none;background:none;color:var(--text-muted);cursor:pointer;font:inherit;font-size:12px}.command-tabs button[aria-selected=true]{color:var(--text-primary);border-bottom:2px solid var(--accent)}.commands{display:flex;flex-direction:column;gap:10px}.commands .btn{min-height:48px;justify-content:flex-start}.commands small{font-size:10px;opacity:.65;margin-left:auto}.item-command{display:flex;flex-direction:column;align-items:flex-start}.item-command small{margin-left:0}.battle-log{padding:24px}.battle-log article{padding:16px 0;border-bottom:1px solid var(--border-subtle)}.battle-log article:last-child{border:0}.battle-log article>span{font-size:10px;color:var(--text-muted)}.battle-log article p{font-size:14px;line-height:1.9;white-space:pre-wrap;margin-top:6px}.battle-error{color:var(--danger);font-size:12px}@media(max-width:850px){.battle-layout{grid-template-columns:1fr}.battle-command{position:static}.combatant{min-width:110px}.battle-view{gap:16px}.battle-field{padding:16px}}@media(prefers-reduced-motion:reduce){*{transition:none!important}}
</style>
