// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick } from "vue";
import WorldGenerationView from "@/views/WorldGenerationView.vue";

const mocked = vi.hoisted(() => ({
  generate: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn() }), onBeforeRouteLeave: vi.fn() }));
vi.mock("@/app/stores/world", () => ({ useWorldStore: () => ({ saveWorld: vi.fn() }) }));
vi.mock("@/app/composables/useToast", () => ({ useToast: () => ({ showError: mocked.error, showSuccess: mocked.success }) }));
vi.mock("@/modules/ai/world-gen-service", () => ({
  DEFAULT_LOCATION_COUNT: 1, DEFAULT_NPC_COUNT: 1, DEFAULT_QUEST_COUNT: 1,
  DEFAULT_ITEM_COUNT: 1, DEFAULT_SKILL_COUNT: 1, DEFAULT_WEEKLY_QUEST_COUNT: 1,
  MAX_LOCATION_COUNT: 10, MAX_NPC_COUNT: 10, MAX_QUEST_COUNT: 10,
  resolveGenerationConfig: async () => ({ providerName: "test", modelName: "test" }),
  generateWorldFromBrief: mocked.generate,
}));

async function flush(): Promise<void> {
  await Promise.resolve();
  await nextTick();
  await Promise.resolve();
  await nextTick();
}

const draft = {
  world: { name: "已有草稿", description: "保留原预览", era: "旧时代", geography: "旧地点", socialStructure: "旧社会", locations: [], npcs: [], quests: [], items: [], skills: [], endings: [], weeklyQuestPool: [], attributeDefinitions: [] },
  steps: [], notes: [], dropped: [],
};

describe("世界生成预览", () => {
  afterEach(() => { document.body.innerHTML = ""; vi.resetAllMocks(); });

  it("重新生成失败或取消时保留旧草稿，成功时才替换", async () => {
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp(WorldGenerationView);
    app.component("RouterLink", { template: "<span><slot /></span>" });
    app.mount(root);
    await flush();

    const brief = root.querySelector<HTMLTextAreaElement>("textarea")!;
    brief.value = "设定";
    brief.dispatchEvent(new Event("input", { bubbles: true }));
    mocked.generate.mockResolvedValueOnce(draft);
    await nextTick();
    root.querySelector<HTMLButtonElement>(".generate-button")!.click();
    await flush();
    expect(root.querySelector(".result-card h2")?.textContent).toBe("已有草稿");

    mocked.generate.mockRejectedValueOnce(new Error("生成失败"));
    root.querySelector<HTMLButtonElement>(".generate-button")!.click();
    await flush();
    expect(root.querySelector(".result-card h2")?.textContent).toBe("已有草稿");
    expect(mocked.error).toHaveBeenCalledWith("生成失败");

    let complete!: (value: unknown) => void;
    mocked.generate.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    root.querySelector<HTMLButtonElement>(".generate-button")!.click();
    await nextTick();
    [...root.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("取消生成"))!.click();
    complete({ ...draft, world: { ...draft.world, name: "取消的草稿" } });
    await flush();
    expect(root.querySelector(".result-card h2")?.textContent).toBe("已有草稿");

    mocked.generate.mockResolvedValueOnce({ ...draft, world: { ...draft.world, name: "新草稿" } });
    root.querySelector<HTMLButtonElement>(".generate-button")!.click();
    await flush();
    expect(root.querySelector(".result-card h2")?.textContent).toBe("新草稿");
    app.unmount();
  });
});
