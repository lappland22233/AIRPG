import { computed, shallowRef, type Component } from 'vue';
import type { Router } from 'vue-router';
import { Compass, FolderDown, HardDrive, Puzzle, Settings, Sparkles, UserRound, Backpack, ScrollText, Map, Users, BookOpen, Brain, Bug, Wand2 } from '@lucide/vue';

/** One navigation contract shared by the desktop shell, mobile drawer and tabs.
 * Route titles stay in router metadata. Feature modules may register their own
 * entries without teaching the shell about their pages. */
export interface NavigationEntry {
  id: string;
  routeName: string;
  label?: string;
  icon: Component;
  section: 'workspace' | 'adventure';
  order: number;
}

const entries = shallowRef<readonly NavigationEntry[]>([
  { id: 'home', routeName: 'home', label: '首页', icon: Compass, section: 'workspace', order: 0 },
  { id: 'saves', routeName: 'saves', label: '存档', icon: FolderDown, section: 'workspace', order: 10 },
  { id: 'settings-ai', routeName: 'settings-ai', label: 'AI 服务', icon: Sparkles, section: 'workspace', order: 20 },
  { id: 'plugins', routeName: 'plugins', label: '扩展', icon: Puzzle, section: 'workspace', order: 30 },
  { id: 'storage', routeName: 'storage', label: '存储', icon: HardDrive, section: 'workspace', order: 35 },
  { id: 'settings', routeName: 'settings', label: '设置', icon: Settings, section: 'workspace', order: 40 },
  { id: 'debug', routeName: 'debug', label: '调试', icon: Bug, section: 'workspace', order: 50 },
  { id: 'game', routeName: 'game', label: '冒险', icon: Compass, section: 'adventure', order: 0 },
  { id: 'character', routeName: 'character', label: '角色', icon: UserRound, section: 'adventure', order: 10 },
  { id: 'inventory', routeName: 'inventory', label: '背包', icon: Backpack, section: 'adventure', order: 20 },
  { id: 'quests', routeName: 'quests', label: '任务', icon: ScrollText, section: 'adventure', order: 30 },
  { id: 'map', routeName: 'map', label: '地图', icon: Map, section: 'adventure', order: 40 },
  { id: 'relationships', routeName: 'relationships', label: '关系', icon: Users, section: 'adventure', order: 50 },
  { id: 'journal', routeName: 'journal', label: '见闻', icon: BookOpen, section: 'adventure', order: 60 },
  { id: 'memory', routeName: 'memory', label: '记忆', icon: Brain, section: 'adventure', order: 70 },
  { id: 'god', routeName: 'god', label: 'God模式', icon: Wand2, section: 'adventure', order: 80 },
]);

export function registerNavigationEntry(entry: NavigationEntry): () => void {
  if (!entry.id.trim() || entries.value.some(item => item.id === entry.id)) {
    throw new Error(`重复或空白的导航标识：${entry.id}`);
  }
  const registered = { ...entry };
  entries.value = [...entries.value, registered];
  return () => { entries.value = entries.value.filter(item => item !== registered); };
}

export function useNavigation(router: Router, worldId: () => string) {
  return computed(() => entries.value
    .filter(item => router.hasRoute(item.routeName) && (item.section !== 'adventure' || worldId()))
    .sort((a, b) => a.order - b.order)
    .map(item => {
      const route = router.getRoutes().find(route => route.name === item.routeName);
      return {
        ...item,
        label: item.label ?? String(route?.meta.title ?? item.id),
        title: String(route?.meta.title ?? item.label ?? item.id),
        to: { name: item.routeName, ...(item.section === 'adventure' ? {
          params: { worldId: worldId() },
          ...(router.currentRoute.value.params.worldId === worldId() && typeof router.currentRoute.value.query.timeline === 'string'
            ? { query: { timeline: router.currentRoute.value.query.timeline } } : {}),
        } : {}) },
      };
    }));
}
