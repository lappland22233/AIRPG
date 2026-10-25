<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { useRoute } from "vue-router";
import { RouterLink } from "vue-router";
import { Home, FolderDown, Puzzle, Settings as SettingsIcon, Sun, Moon, HardDrive, Menu, X, ArrowLeft } from "@lucide/vue";
import { useSettingsStore } from "@/app/stores/settings";
import { useGameStore } from "@/app/stores/game";
import { useGoalGuidance } from "@/app/composables/useGoalGuidance";
import { useToast } from "@/app/composables/useToast";
import ToastHost from "@/components/common/ToastHost.vue";
import TopbarGoalChip from "@/components/guidance/TopbarGoalChip.vue";

const settings = useSettingsStore();
const game = useGameStore();
const { goal } = useGoalGuidance();
const { toast, dismiss } = useToast();
const route = useRoute();
const mobileNavOpen = ref(false);
const storageLabel = ref("—");

const navItems = [
  { to: "/", label: "首页", icon: Home },
  { to: "/saves", label: "存档", icon: FolderDown },
  { to: "/plugins", label: "插件", icon: Puzzle },
  { to: "/settings", label: "设置", icon: SettingsIcon },
];

const isHome = computed(() => route.path === "/");

// 仅游戏路由展示顶栏目标 chip（AppShell 在非游戏路由同样挂载，无游戏时 goal 为 null 不渲染）
const isGameRoute = computed(() => route.path.startsWith("/game/"));

// 游戏子页面（角色/背包/任务/地图/关系/日志/记忆/调试）显示返回冒险入口
// worldId 优先取 store（目标 chip 跳转用），未就绪时退回路由参数（返回冒险链接用）
const gameWorldId = computed(() =>
  game.worldId ?? (typeof route.params.worldId === "string" ? route.params.worldId : ""),
);
const isGameSubPage = computed(() => !!gameWorldId.value && route.name !== "game");

async function refreshStorage(): Promise<void> {
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      const mb = (est.usage ?? 0) / (1024 * 1024);
      storageLabel.value = `${mb < 1 ? "<1" : mb.toFixed(1)} MB`;
    } else {
      storageLabel.value = "不可用";
    }
  } catch {
    storageLabel.value = "不可用";
  }
}

function closeMobileNav(): void {
  mobileNavOpen.value = false;
}

onMounted(() => {
  void refreshStorage();
  window.addEventListener("focus", refreshStorage);
});

onUnmounted(() => {
  window.removeEventListener("focus", refreshStorage);
});
</script>

<template>
  <div class="shell">
    <header class="topbar">
      <div class="topbar-inner">
        <RouterLink to="/" class="brand" @click="closeMobileNav">
          <span class="brand-mark">LP</span>
          <span class="brand-name">Worldloom Engine</span>
        </RouterLink>

        <nav class="topbar-nav" aria-label="主导航">
          <RouterLink
            v-for="item in navItems"
            :key="item.to"
            :to="item.to"
            class="nav-link"
            active-class="nav-link-active"
          >
            <component :is="item.icon" :size="16" :stroke-width="2" />
            <span>{{ item.label }}</span>
          </RouterLink>
        </nav>

        <div class="topbar-actions">
          <!-- 顶栏目标 chip：仅游戏路由且游戏就绪时显示（内含回 GameView 的跳转） -->
          <TopbarGoalChip v-if="isGameRoute && game.isReady" :goal="goal" :world-id="gameWorldId" />
          <RouterLink
            v-if="isGameSubPage"
            :to="`/game/${gameWorldId}`"
            class="btn btn-ghost btn-sm back-to-game"
          >
            <ArrowLeft :size="15" /> 返回冒险
          </RouterLink>
          <button
            class="btn btn-ghost btn-icon"
            :aria-label="settings.theme === 'dark' ? '切换到浅色主题' : '切换到暗色主题'"
            @click="settings.toggleTheme()"
          >
            <Sun v-if="settings.theme === 'dark'" :size="18" />
            <Moon v-else :size="18" />
          </button>
          <button
            class="btn btn-ghost btn-icon mobile-only"
            :aria-label="mobileNavOpen ? '关闭菜单' : '打开菜单'"
            @click="mobileNavOpen = !mobileNavOpen"
          >
            <X v-if="mobileNavOpen" :size="20" />
            <Menu v-else :size="20" />
          </button>
        </div>
      </div>
    </header>

    <!-- 移动端抽屉导航 -->
    <transition name="fade">
      <div v-if="mobileNavOpen" class="mobile-drawer" @click.self="closeMobileNav">
        <nav class="mobile-drawer-panel panel" aria-label="移动端导航">
          <RouterLink
            v-for="item in navItems"
            :key="item.to"
            :to="item.to"
            class="mobile-nav-link"
            active-class="mobile-nav-link-active"
            @click="closeMobileNav"
          >
            <component :is="item.icon" :size="18" />
            <span>{{ item.label }}</span>
          </RouterLink>
        </nav>
      </div>
    </transition>

    <main class="main">
      <router-view v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <component :is="Component" />
        </transition>
      </router-view>
    </main>

    <ToastHost :toast="toast" @dismiss="dismiss" />

    <footer class="statusbar" v-if="!isHome">
      <span class="status-item"><HardDrive :size="13" /> 本地存储 {{ storageLabel }}</span>
      <span class="status-item status-dim">Worldloom Engine v0.1.0</span>
    </footer>

    <!-- 移动端底部标签栏 -->
    <nav class="tabbar" aria-label="底部导航">
      <RouterLink
        v-for="item in navItems"
        :key="item.to"
        :to="item.to"
        class="tab-link"
        active-class="tab-link-active"
      >
        <component :is="item.icon" :size="20" />
        <span>{{ item.label }}</span>
      </RouterLink>
    </nav>
  </div>
</template>

<style scoped>
.shell {
  min-height: 100%;
  display: flex;
  flex-direction: column;
}

.topbar {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: var(--z-sticky);
  height: var(--topbar-h);
  background: var(--bg-glass-strong);
  backdrop-filter: blur(16px);
  border-bottom: 1px solid var(--border-subtle);
}

.topbar-inner {
  max-width: var(--content-max);
  margin: 0 auto;
  height: 100%;
  display: flex;
  align-items: center;
  gap: var(--space-6);
  padding: 0 var(--space-5);
}

.brand {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  color: var(--text-primary);
  font-weight: 700;
  flex-shrink: 0;
}

.brand:hover {
  color: var(--text-primary);
}

.brand-mark {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  font-weight: 700;
  color: var(--text-on-accent);
  background: linear-gradient(135deg, var(--accent) 0%, var(--accent-strong) 100%);
  border-radius: var(--radius-sm);
  box-shadow: var(--glow-accent);
}

.brand-name {
  font-size: var(--text-lg);
  letter-spacing: 0.02em;
}

.topbar-nav {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex: 1;
}

.nav-link {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-secondary);
  border-radius: var(--radius-md);
  transition: all var(--transition-fast);
}

.nav-link:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.nav-link-active {
  color: var(--accent);
  background: var(--accent-dim);
}

.topbar-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.mobile-only {
  display: none;
}

.mobile-drawer {
  position: fixed;
  inset: var(--topbar-h) 0 0;
  z-index: var(--z-drawer);
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(2px);
}

.mobile-drawer-panel {
  margin: var(--space-3);
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}

.mobile-nav-link {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3);
  font-weight: 600;
  color: var(--text-secondary);
  border-radius: var(--radius-md);
}

.mobile-nav-link-active {
  color: var(--accent);
  background: var(--accent-dim);
}

.main {
  flex: 1;
  padding-top: var(--topbar-h);
  padding-bottom: calc(var(--statusbar-h) + var(--space-6));
}

.statusbar {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  z-index: var(--z-sticky);
  height: var(--statusbar-h);
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-5);
  padding: 0 var(--space-5);
  font-size: var(--text-xs);
  color: var(--text-muted);
  background: var(--bg-glass-strong);
  border-top: 1px solid var(--border-subtle);
}

.status-item {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.status-dim {
  opacity: 0.7;
}

.tabbar {
  display: none;
}

@media (max-width: 860px) {
  .topbar-nav {
    display: none;
  }

  .mobile-only {
    display: inline-flex;
  }

  .statusbar {
    display: none;
  }

  .main {
    padding-bottom: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px) + var(--space-4));
  }

  .tabbar {
    position: fixed;
    bottom: 0;
    left: 0;
    right: 0;
    z-index: var(--z-sticky);
    height: calc(var(--tabbar-h) + env(safe-area-inset-bottom, 0px));
    padding-bottom: env(safe-area-inset-bottom, 0px);
    display: flex;
    background: var(--bg-glass-strong);
    backdrop-filter: blur(16px);
    border-top: 1px solid var(--border-subtle);
  }

  .tab-link {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 2px;
    font-size: var(--text-xs);
    font-weight: 600;
    color: var(--text-muted);
    transition: color var(--transition-fast);
  }

  .tab-link-active {
    color: var(--accent);
  }
}
</style>
