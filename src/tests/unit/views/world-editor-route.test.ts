// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { createPinia } from "pinia";
import { createApp, h, nextTick } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import WorldEditorView from "@/views/WorldEditorView.vue";

it("编辑器复用时确认切换，加载并保存目标世界的草稿", async () => {
  await resetDatabase();
  const source = { ...testWorld(), name: "第一个世界" };
  const target = { ...testWorld(), name: "第二个世界" };
  await worldsRepository.putMany([source, target]);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/worlds/:worldId/edit", name: "world-edit", component: WorldEditorView }],
  });
  await router.push(`/worlds/${source.id}/edit`);
  await router.isReady();
  const root = document.createElement("div");
  document.body.append(root);
  const app = createApp({ render: () => h(RouterView) }).use(createPinia()).use(router);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

  try {
    app.mount(root);
    const nameInput = () => root.querySelector<HTMLInputElement>("#world-name");
    await vi.waitFor(() => expect(nameInput()?.value).toBe(source.name));

    nameInput()!.value = "待放弃的草稿";
    nameInput()!.dispatchEvent(new Event("input", { bubbles: true }));
    await nextTick();
    await router.push(`/worlds/${target.id}/edit`);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.params.worldId).toBe(source.id);
    expect(nameInput()?.value).toBe("待放弃的草稿");

    confirm.mockReturnValue(true);
    await router.push(`/worlds/${target.id}/edit`);
    await vi.waitFor(() => expect(nameInput()?.value).toBe(target.name));
    nameInput()!.value = "只修改第二个世界";
    nameInput()!.dispatchEvent(new Event("input", { bubbles: true }));
    root.querySelector<HTMLButtonElement>(".editor-actions .btn-primary")!.click();

    await vi.waitFor(async () => expect((await worldsRepository.get(target.id))?.name).toBe("只修改第二个世界"));
    expect((await worldsRepository.get(source.id))?.name).toBe(source.name);
  } finally {
    confirm.mockRestore();
    app.unmount();
    root.remove();
  }
});
