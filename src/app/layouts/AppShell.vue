<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { Sun, Moon, HardDrive, Menu, X, ArrowLeft, Swords, ChevronRight, Compass } from '@lucide/vue';
import { useSettingsStore } from '@/app/stores/settings';
import { useGameStore } from '@/app/stores/game';
import { useGoalGuidance } from '@/app/composables/useGoalGuidance';
import { useToast } from '@/app/composables/useToast';
import { useNavigation } from '@/app/navigation';
import { routeTimeline } from '@/app/timeline-route';
import { roleplayTimelineId } from '@/db/repositories/timelines-repository';
import ToastHost from '@/components/common/ToastHost.vue';
import TopbarGoalChip from '@/components/guidance/TopbarGoalChip.vue';
import { LOCAL_STORAGE_UPDATED_EVENT, STORAGE_WARNING_EVENT } from '@/modules/save/storage-events';
import type { StorageWarningDetail } from '@/modules/save/storage-events';

const settings = useSettingsStore();
const game = useGameStore();
const { goal } = useGoalGuidance();
const { toast, show, dismiss } = useToast();
const route = useRoute();
const router = useRouter();
const mobileNavOpen = ref(false);
const menuButton = ref<HTMLButtonElement>();
const drawer = ref<HTMLElement>();
const storageLabel = ref('—');
const isGameRoute = computed(() => route.path.startsWith('/game/'));
const gameWorldId = computed(() => typeof route.params.worldId === 'string' ? route.params.worldId : game.worldId ?? '');
const selectedTimeline = computed(() => routeTimeline(route, gameWorldId.value));
const activeAdventure = computed(() => game.timelineId === selectedTimeline.value && game.worldId === gameWorldId.value);
const roleplayRoute = computed(() => isGameRoute.value && (
  selectedTimeline.value === roleplayTimelineId(gameWorldId.value) || (activeAdventure.value && game.isRoleplay)
));
const combatLocked = computed(() => game.isReady && game.inCombat && (!isGameRoute.value || activeAdventure.value));
const pageTitle = computed(() => roleplayRoute.value ? '纯角色扮演' : String(route.meta.title ?? '织世引擎'));
const navigation = useNavigation(router, () => isGameRoute.value ? gameWorldId.value : '');
const workspaceNav = computed(() => navigation.value.filter(item => item.section === 'workspace'));
const adventureNav = computed(() => roleplayRoute.value ? [] : navigation.value.filter(item => item.section === 'adventure'));
const isGameSubPage = computed(() => isGameRoute.value && route.name !== 'game' && !combatLocked.value);
const mobileTabs = computed(() => isGameRoute.value ? adventureNav.value.slice(0, 5) : workspaceNav.value);

async function refreshStorage(): Promise<void> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    if (!estimate) { storageLabel.value = '不可用'; return; }
    const mb = (estimate.usage ?? 0) / (1024 * 1024);
    storageLabel.value = `${mb < 1 ? '<1' : mb.toFixed(1)} MB`;
  } catch { storageLabel.value = '不可用'; }
}

// 存储层告警桥接：modules 层不依赖 app 层，通过 window 事件上抛，这里转成用户可见 toast
function handleStorageWarning(event: Event): void {
  const detail = (event as CustomEvent<StorageWarningDetail>).detail;
  show(detail?.message ?? '本地存储空间异常，请导出存档备份', 'warning');
  void refreshStorage();
}

function closeMobileNav(restoreFocus = false): void {
  mobileNavOpen.value = false;
  if (restoreFocus) void nextTick(() => menuButton.value?.focus());
}
function handleKey(event: KeyboardEvent): void {
  if (!mobileNavOpen.value) return;
  if (event.key === 'Escape') { event.preventDefault(); closeMobileNav(true); }
  if (event.key === 'Tab') {
    const focusable = drawer.value?.querySelectorAll<HTMLElement>('a[href],button:not([disabled])');
    if (!focusable?.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  }
}
watch(mobileNavOpen, async open => {
  document.body.style.overflow = open ? 'hidden' : '';
  if (open) { await nextTick(); drawer.value?.querySelector<HTMLElement>('button')?.focus(); }
});
watch(() => route.fullPath, () => closeMobileNav());
watch([combatLocked, () => route.fullPath], () => {
  if (combatLocked.value && game.worldId && route.name !== 'combat') {
    closeMobileNav();
    void router.replace({ name: 'combat', params: { worldId: game.worldId }, query: { timeline: game.timelineId } });
  }
}, { immediate: true });
onMounted(() => { void refreshStorage(); window.addEventListener('focus', refreshStorage); window.addEventListener(LOCAL_STORAGE_UPDATED_EVENT, refreshStorage); window.addEventListener(STORAGE_WARNING_EVENT, handleStorageWarning); window.addEventListener('keydown', handleKey); });
onUnmounted(() => { window.removeEventListener('focus', refreshStorage); window.removeEventListener(LOCAL_STORAGE_UPDATED_EVENT, refreshStorage); window.removeEventListener(STORAGE_WARNING_EVENT, handleStorageWarning); window.removeEventListener('keydown', handleKey); document.body.style.overflow = ''; });
</script>

<template>
  <div class="shell" :class="{ 'shell-adventure': isGameRoute, 'shell-combat': combatLocked, 'shell-game': route.name === 'game', 'shell-roleplay': roleplayRoute }">
    <a class="skip-link" href="#main-content">跳至主要内容</a>
    <header class="topbar">
      <div class="topbar-inner">
        <component :is="combatLocked ? 'div' : RouterLink" :to="combatLocked ? undefined : '/'" class="brand">
          <span class="brand-mark" aria-hidden="true">织</span>
          <span class="brand-copy"><span class="brand-name">织世引擎</span><span class="brand-subtitle">WORLDLOOM</span></span>
        </component>
        <nav v-if="!combatLocked" class="topbar-nav" aria-label="主导航">
          <RouterLink v-for="item in workspaceNav" :key="item.id" :to="item.to" class="nav-link" :class="{ 'nav-link-active': route.name === item.routeName || (item.routeName === 'home' && route.name === 'world-new') }" :aria-current="route.name === item.routeName ? 'page' : undefined">
            <component :is="item.icon" :size="16" /><span>{{ item.label }}</span>
          </RouterLink>
        </nav>
        <div v-else class="combat-mode"><Swords :size="17" /><strong>战斗模式</strong><span>第 {{ game.combat?.round ?? 1 }} 回合</span></div>
        <div class="topbar-actions">
          <RouterLink v-if="isGameSubPage" :to="{ name: 'game', params: { worldId: gameWorldId }, query: typeof route.query.timeline === 'string' ? { timeline: route.query.timeline } : {} }" class="btn btn-ghost btn-sm back-to-game"><ArrowLeft :size="15" /> 返回冒险</RouterLink>
          <button class="btn btn-ghost btn-icon" :aria-label="settings.theme === 'dark' ? '切换到浅色主题' : '切换到暗色主题'" @click="settings.toggleTheme()"><Sun v-if="settings.theme === 'dark'" :size="18" /><Moon v-else :size="18" /></button>
          <button v-if="!combatLocked" ref="menuButton" class="btn btn-ghost btn-icon mobile-menu-button" aria-label="打开菜单" aria-controls="mobile-navigation" :aria-expanded="mobileNavOpen" @click="mobileNavOpen = true"><Menu :size="21" /></button>
        </div>
      </div>
    </header>

    <div v-if="isGameRoute && !combatLocked && !roleplayRoute" class="contextbar">
      <nav class="contextbar-nav" aria-label="冒险导航">
        <RouterLink v-for="item in adventureNav" :key="item.id" :to="item.to" class="context-link" :class="{ 'context-link-active': route.name === item.routeName }" :aria-current="route.name === item.routeName ? 'page' : undefined"><component :is="item.icon" :size="15" /><span>{{ item.label }}</span></RouterLink>
      </nav>
      <TopbarGoalChip v-if="game.isReady" :goal="goal" :world-id="gameWorldId" />
    </div>

    <Transition name="drawer">
      <div v-if="mobileNavOpen && !combatLocked" class="mobile-drawer" @click.self="closeMobileNav(true)">
        <section id="mobile-navigation" ref="drawer" class="mobile-drawer-panel" role="dialog" aria-modal="true" aria-labelledby="navigation-title">
          <header class="drawer-header"><div><span class="eyebrow">WORLDLOOM</span><h2 id="navigation-title">旅途导航</h2></div><button class="btn btn-ghost btn-icon" aria-label="关闭菜单" @click="closeMobileNav(true)"><X :size="21" /></button></header>
          <template v-if="adventureNav.length"><p class="drawer-section-title">当前冒险</p><nav aria-label="移动端冒险导航"><RouterLink v-for="item in adventureNav" :key="item.id" :to="item.to" class="mobile-nav-link" :class="{ 'mobile-nav-link-active': route.name === item.routeName }"><component :is="item.icon" :size="18" /><span>{{ item.title }}</span><ChevronRight :size="15" /></RouterLink></nav></template>
          <p class="drawer-section-title">工作空间</p><nav aria-label="移动端主导航"><RouterLink v-for="item in workspaceNav" :key="item.id" :to="item.to" class="mobile-nav-link" :class="{ 'mobile-nav-link-active': route.name === item.routeName }"><component :is="item.icon" :size="18" /><span>{{ item.title }}</span><ChevronRight :size="15" /></RouterLink></nav>
        </section>
      </div>
    </Transition>

    <main id="main-content" class="main" tabindex="-1" :aria-label="pageTitle"><router-view /></main>
    <ToastHost :toast="toast" @dismiss="dismiss" />
    <footer class="statusbar"><span class="status-item"><Swords v-if="combatLocked" :size="13" /><Compass v-else :size="13" />{{ combatLocked ? '战斗结束后返回探索' : '每个选择，织就你的世界' }}</span><RouterLink to="/storage" class="status-item status-storage" title="打开本地存储管理"><HardDrive :size="13" /> 本地存储 {{ storageLabel }} <ChevronRight :size="12" /></RouterLink></footer>
    <nav v-if="!combatLocked && !roleplayRoute" class="tabbar" aria-label="底部导航"><RouterLink v-for="item in mobileTabs" :key="item.id" :to="item.to" class="tab-link" :class="{ 'tab-link-active': route.name === item.routeName }"><component :is="item.icon" :size="19" /><span>{{ item.label }}</span></RouterLink></nav>
  </div>
</template>

<style scoped>
.shell { min-height: 100%; display: flex; flex-direction: column; }
.topbar { position: fixed; inset: 0 0 auto; z-index: var(--z-sticky); height: var(--topbar-h); background: var(--bg-glass-strong); backdrop-filter: blur(18px); border-bottom: 1px solid var(--border-subtle); }
.topbar-inner { max-width: var(--content-max); margin: 0 auto; height: 100%; display: flex; align-items: center; gap: var(--space-8); padding: 0 var(--space-6); }
.brand { display: flex; align-items: center; gap: var(--space-3); color: var(--text-primary); flex-shrink: 0; }
.brand:hover { color: var(--text-primary); }
.brand-mark { display: grid; place-items: center; width: 38px; height: 40px; font-family: var(--font-serif); font-size: 23px; font-weight: 700; color: var(--accent); border: 1px solid var(--border-accent); border-radius: var(--radius-sm); background: var(--accent-dim); }
.brand-copy { display: flex; flex-direction: column; gap: 1px; }
.brand-name { font-size: 15px; font-weight: 700; letter-spacing: .12em; }
.brand-subtitle { font-size: 9px; font-family: var(--font-mono); letter-spacing: .18em; color: var(--text-muted); }
.topbar-nav { display: flex; align-items: center; gap: 4px; flex: 1; }
.nav-link { display: flex; align-items: center; gap: 7px; padding: 8px 12px; font-size: var(--text-sm); font-weight: 600; color: var(--text-secondary); border-radius: var(--radius-sm); }
.nav-link:hover,.context-link:hover { color: var(--text-primary); background: var(--bg-hover); }
.nav-link-active { color: var(--accent); background: var(--accent-dim); }
.topbar-actions { margin-left: auto; display: flex; align-items: center; gap: var(--space-2); }
.mobile-menu-button { display: none; }
.contextbar { position: sticky; top: var(--topbar-h); z-index: calc(var(--z-sticky) - 1); margin-top: var(--topbar-h); min-height: var(--contextbar-h); padding: 0 var(--space-6); background: var(--bg-raised); border-bottom: 1px solid var(--border-subtle); display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); }
.contextbar-nav { display: flex; flex-wrap: wrap; gap: 2px; }
.context-link { display: flex; align-items: center; gap: 6px; color: var(--text-secondary); font-size: var(--text-sm); padding: 10px; border-bottom: 2px solid transparent; }
.context-link-active { color: var(--accent); border-bottom-color: var(--accent); }
.combat-mode { display: flex; align-items: center; gap: var(--space-2); color: var(--danger); }
.combat-mode span { padding-left: var(--space-3); color: var(--text-secondary); font-size: var(--text-xs); }
.main { flex: 1; min-width: 0; padding-top: var(--topbar-h); padding-bottom: calc(var(--statusbar-h) + var(--space-6)); }
.shell-adventure .main { padding-top: 0; }
.shell-combat .main,.shell-roleplay .main { padding-top: var(--topbar-h); }
.main:focus { outline: none; }
.statusbar { position: fixed; inset: auto 0 0; z-index: var(--z-sticky); height: var(--statusbar-h); display: flex; align-items: center; justify-content: space-between; gap: var(--space-5); padding: 0 var(--space-6); font-size: 11px; color: var(--text-muted); background: var(--bg-glass-strong); border-top: 1px solid var(--border-subtle); }
.status-item { display: inline-flex; align-items: center; gap: 6px; }
.status-storage { color: inherit; transition: color var(--transition-fast); }.status-storage:hover { color: var(--accent); }
.tabbar { display: none; }
.mobile-drawer { position: fixed; inset: 0; z-index: var(--z-drawer); background: rgba(0,0,0,.55); backdrop-filter: blur(3px); }
.mobile-drawer-panel { position: absolute; inset: 0 0 0 auto; width: min(360px, 90vw); padding: var(--space-6); overflow-y: auto; background: var(--bg-raised); border-left: 1px solid var(--border-subtle); box-shadow: var(--shadow-pop); }
.drawer-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-6); }
.drawer-header h2 { font-size: var(--text-xl); margin-top: 5px; }
.drawer-section-title { color: var(--text-muted); font-size: var(--text-xs); margin: var(--space-6) 0 var(--space-2); }
.mobile-nav-link { display: flex; align-items: center; gap: var(--space-3); padding: var(--space-3); color: var(--text-secondary); border-radius: var(--radius-sm); font-size: var(--text-sm); }
.mobile-nav-link span { flex: 1; }
.mobile-nav-link-active { color: var(--accent); background: var(--accent-dim); }
.drawer-enter-active,.drawer-leave-active { transition: opacity var(--transition-base); }
.drawer-enter-active .mobile-drawer-panel,.drawer-leave-active .mobile-drawer-panel { transition: transform var(--transition-base); }
.drawer-enter-from,.drawer-leave-to { opacity: 0; }
.drawer-enter-from .mobile-drawer-panel,.drawer-leave-to .mobile-drawer-panel { transform: translateX(100%); }
@media (max-width: 1100px) { .topbar-inner { gap: var(--space-4); }.nav-link { padding: 8px 9px; }.contextbar :deep(.goal-chip) { display: none; } }
@media (max-width: 860px) {
  .topbar-inner { padding: 0 var(--space-4); }.topbar-nav,.contextbar,.statusbar { display: none; }.mobile-menu-button { display: inline-flex; }.brand-mark { width: 32px; height: 34px; font-size: 21px; }.brand-name { font-size: 14px; }.brand-subtitle { font-size: 8px; }.topbar-actions { gap: 2px; }.back-to-game { font-size: 11px; padding: 4px 6px; gap: 3px; }
  .shell-adventure .main,.main { padding-top: var(--topbar-h); padding-bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + var(--space-4)); }
  .shell-combat .main { padding-bottom: var(--space-4); }
  .shell-roleplay .main { padding-bottom: calc(var(--space-2) + env(safe-area-inset-bottom, 0px)); }
  .tabbar { position: fixed; inset: auto 0 0; z-index: var(--z-sticky); min-height: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px)); padding: 5px var(--space-2) env(safe-area-inset-bottom, 0px); display: flex; background: var(--bg-glass-strong); backdrop-filter: blur(18px); border-top: 1px solid var(--border-subtle); }
  .tab-link { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; font-size: 10px; font-weight: 600; color: var(--text-muted); border-radius: var(--radius-sm); padding: 5px 0; }.tab-link-active { color: var(--accent); background: var(--accent-dim); }
  .combat-mode { margin-left: auto; font-size: var(--text-sm); }.combat-mode span { display: none; }
}
@media (min-width: 861px) { .shell-game:not(.shell-roleplay) .main { flex: 0 0 calc(100dvh - var(--topbar-h) - var(--contextbar-h) - 1px); min-height: 0; overflow: hidden; } }
@media (max-width: 380px) { .brand-subtitle { display: none; }.brand-copy { display: none; } }
</style>
