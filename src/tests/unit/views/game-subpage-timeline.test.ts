// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import { createApp, h } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { useGameStore } from "@/app/stores/game";
import { createBranch } from "@/modules/save/timeline-manager";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";
import CharacterView from "@/views/CharacterView.vue";
import InventoryView from "@/views/InventoryView.vue";
import JournalView from "@/views/JournalView.vue";

it("角色、背包和日志在同一组件只改 timeline 查询参数时加载对应分支", async () => {
  await resetDatabase();
  const world = testWorld();
  const main = await startTemplateWorld(world);
  const branch = await createBranch(world.id, main.timelineId, main.getState().lastEventSeq, { label: "分支" });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/game/:worldId/character", name: "character", component: CharacterView },
      { path: "/game/:worldId/inventory", name: "inventory", component: InventoryView },
      { path: "/game/:worldId/journal", name: "journal", component: JournalView },
    ],
  });
  await router.push(`/game/${world.id}/character`);
  await router.isReady();
  const root = document.createElement("div");
  document.body.append(root);
  const pinia = createPinia();
  const app = createApp({ render: () => h(RouterView) }).use(pinia).use(router);
  const game = useGameStore(pinia);

  try {
    app.mount(root);
    for (const name of ["character", "inventory", "journal"]) {
      await router.push({ name, params: { worldId: world.id }, query: { timeline: main.timelineId } });
      await vi.waitFor(() => expect(game.isReady && game.timelineId).toBe(main.timelineId));
      await router.replace({ name, params: { worldId: world.id }, query: { timeline: branch.id } });
      await vi.waitFor(() => expect(game.isReady && game.timelineId).toBe(branch.id));
    }
  } finally {
    app.unmount();
    root.remove();
  }
});
