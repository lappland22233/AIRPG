import { createRouter, createWebHistory, createWebHashHistory, type RouteRecordRaw } from "vue-router";
import { mainTimelineId, roleplayTimelineId, timelinesRepository } from "@/db/repositories/timelines-repository";

/**
 * 路由表：游戏内子页面（角色/背包/任务/地图/关系/日志/记忆）与调试面板
 * 将在阶段 2-8 逐步实现，当前由 PlaceholderView 明确标注所属阶段。
 */
const routes: RouteRecordRaw[] = [
  {
    path: "/",
    name: "home",
    component: () => import("@/views/HomeView.vue"),
    meta: { title: "世界选择" },
  },
  {
    path: "/worlds/new",
    name: "world-new",
    component: () => import("@/views/WorldEditorView.vue"),
    meta: { title: "新建世界" },
  },
  {
    path: "/worlds/generate",
    name: "world-generate",
    component: () => import("@/views/WorldGenerationView.vue"),
    meta: { title: "AI 世界生成" },
  },
  {
    path: "/worlds/:worldId/edit",
    name: "world-edit",
    component: () => import("@/views/WorldEditorView.vue"),
    meta: { title: "世界编辑器" },
  },
  {
    path: "/game/:worldId",
    name: "game",
    component: () => import("@/views/GameView.vue"),
    meta: { title: "冒险" },
  },
  {
    path: "/game/:worldId/combat",
    name: "combat",
    component: () => import("@/views/CombatView.vue"),
    meta: { title: "战斗", mode: "combat" },
  },
  {
    path: "/game/:worldId/character",
    name: "character",
    component: () => import("@/views/CharacterView.vue"),
    meta: { title: "角色状态" },
  },
  {
    path: "/game/:worldId/inventory",
    name: "inventory",
    component: () => import("@/views/InventoryView.vue"),
    meta: { title: "背包与装备" },
  },
  {
    path: "/game/:worldId/quests",
    name: "quests",
    component: () => import("@/views/QuestView.vue"),
    meta: { title: "任务日志" },
  },
  {
    path: "/game/:worldId/map",
    name: "map",
    component: () => import("@/views/MapView.vue"),
    meta: { title: "世界地图" },
  },
  {
    path: "/game/:worldId/relationships",
    name: "relationships",
    component: () => import("@/views/RelationshipsView.vue"),
    meta: { title: "人物关系" },
  },
  {
    path: "/game/:worldId/journal",
    name: "journal",
    component: () => import("@/views/JournalView.vue"),
    meta: { title: "历史事件日志" },
  },
  {
    path: "/game/:worldId/god",
    name: "god",
    component: () => import("@/views/GodModeView.vue"),
    meta: { title: "God 模式" },
  },
  {
    path: "/game/:worldId/memory",
    name: "memory",
    component: () => import("@/views/MemoryView.vue"),
    meta: { title: "记忆检索" },
  },
  {
    path: "/memory",
    name: "memory-global",
    component: () => import("@/views/MemoryView.vue"),
    meta: { title: "记忆检索" },
  },
  {
    path: "/saves",
    name: "saves",
    component: () => import("@/views/SaveView.vue"),
    meta: { title: "存档管理" },
  },
  {
    path: "/settings",
    name: "settings",
    component: () => import("@/views/SettingsView.vue"),
    meta: { title: "设置" },
  },
  {
    path: "/storage",
    name: "storage",
    component: () => import("@/views/StorageManagementView.vue"),
    meta: { title: "存储管理" },
  },
  {
    path: "/settings/ai",
    name: "settings-ai",
    component: () => import("@/views/AiSettingsView.vue"),
    meta: { title: "AI 服务与模型配置" },
  },
  {
    path: "/plugins",
    name: "plugins",
    component: () => import("@/views/PluginView.vue"),
    meta: { title: "插件管理" },
  },
  {
    path: "/debug",
    name: "debug",
    component: () => import("@/views/DebugView.vue"),
    meta: { title: "调试面板" },
  },
  {
    path: "/:pathMatch(.*)*",
    name: "not-found",
    component: () => import("@/views/PlaceholderView.vue"),
    meta: { title: "页面不存在" },
  },
];

export const router = createRouter({
  history:
    typeof window !== "undefined" &&
    (window.location.protocol === "file:" || Boolean(window.electronAPI?.isElectron))
      ? createWebHashHistory()
      : createWebHistory(),
  routes,
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 };
  },
});

// Preserve the selected timeline when navigating between pages of one adventure.
// Links from the workspace may explicitly choose another timeline.
router.beforeEach((to, from) => {
  if (typeof to.params.worldId === "string" && to.params.worldId === from.params.worldId &&
      typeof from.query.timeline === "string" && to.query.timeline === undefined) {
    return { path: to.path, query: { ...to.query, timeline: from.query.timeline }, hash: to.hash, replace: true };
  }
});

router.beforeEach(async (to) => {
  const { worldId } = to.params;
  const { timeline } = to.query;
  if (to.name === "game" || !to.path.startsWith("/game/") || typeof worldId !== "string" ||
      typeof timeline !== "string" || !timeline || timeline === mainTimelineId(worldId)) return;

  if (timeline !== roleplayTimelineId(worldId)) {
    const meta = await timelinesRepository.get(timeline);
    if (meta?.worldId !== worldId || meta.mode !== "roleplay") return;
  }
  return { name: "game", params: { worldId }, query: to.query, replace: true };
});

const BASE_TITLE = "Worldloom Engine";

router.afterEach((to) => {
  const title = to.meta.title as string | undefined;
  document.title = title ? `${title} · ${BASE_TITLE}` : BASE_TITLE;
});
