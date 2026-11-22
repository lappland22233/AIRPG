// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, reactive, ref } from "vue";
import GameView from "@/views/GameView.vue";

const mocks = vi.hoisted(() => ({ game: null as any, route: null as any }));
vi.mock("vue-router", () => ({ useRoute: () => mocks.route, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/app/stores/game", () => ({ useGameStore: () => mocks.game }));
vi.mock("@/app/stores/tutorial", () => ({ useTutorialStore: () => ({ skipped: true, currentStepIndex: () => -1 }) }));
vi.mock("@/app/composables/useGoalGuidance", () => ({ useGoalGuidance: () => ({ goal: ref(null), recommendations: ref([]) }) }));
vi.mock("@/app/composables/useToast", () => ({ useToast: () => ({ showError: vi.fn() }) }));
vi.mock("@/components/plugin/PluginPanelHost.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/components/game/TokenUsagePanel.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/components/game/LootPanel.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/components/guidance/TutorialCard.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/components/guidance/CurrentGoalCard.vue", () => ({ default: { template: "<div />" } }));
vi.mock("@/components/guidance/RecommendedActions.vue", () => ({ default: { template: "<div />" } }));

async function flush(): Promise<void> { await Promise.resolve(); await nextTick(); await Promise.resolve(); await nextTick(); }
function select(el: HTMLSelectElement, value: string): void { el.value = value; el.dispatchEvent(new Event("change", { bubbles: true })); }
function input(el: HTMLInputElement, value: string): void { el.value = value; el.dispatchEvent(new Event("input", { bubbles: true })); }
function button(root: Element, text: string): HTMLButtonElement { return [...root.querySelectorAll("button")].find(el => el.textContent?.trim() === text)!; }
function entry(id: string) { return { id, dialogue: [], narration: "长篇剧情", suggestedChoices: [] }; }

function mountGame() {
  mocks.route = reactive({ name: "game", params: { worldId: "world-1" }, query: {} });
  mocks.game = reactive({
    isReady: true, loading: false, error: null, world: { locations: [], items: [], intro: null },
    player: { id: "player", locationId: "location-1", inventory: [], hp: 1, maxHp: 1, mp: 1, maxMp: 1, stamina: 1, maxStamina: 1, level: 1 },
    playerLocation: null, npcsHere: [{ id: "npc-1", name: "甲" }, { id: "npc-2", name: "乙" }],
    characters: [], activeQuests: [], availableQuests: [], reachableLocations: [], partyMembers: [], recruitableNpcs: [],
    playerSkills: [], equippedGear: [],
    entries: [entry("entry-1")], revision: 0, proposals: [], pendingLoot: [], timelineId: "timeline-1",
    currentEnding: null, inCombat: false, submitting: false, generating: false, generationPreview: null,
    turnCount: 0, worldTime: 0, aiEnabled: false, ensureGame: vi.fn(async () => {}), submitAction: vi.fn(),
    negotiateTrade: vi.fn(), acceptTradeDeal: vi.fn(), getRuntime: () => null,
  });
  const root = document.createElement("div"); document.body.append(root);
  const app = createApp(GameView); app.component("RouterLink", { template: "<span><slot /></span>" }); app.mount(root);
  return { app, root, game: mocks.game, route: mocks.route };
}

describe("游戏交互", () => {
  afterEach(() => { document.body.innerHTML = ""; vi.restoreAllMocks(); });

  it("协商期间防连点，目标或条件变化后丢弃过期结果，并清理离场人物", async () => {
    const { app, root, game } = mountGame(); await flush();
    button(root, "人物").click(); await nextTick();
    select(root.querySelector<HTMLSelectElement>("#talk-npc")!, "npc-1");
    const trade = [...root.querySelectorAll(".action-group")].find(el => el.textContent?.includes("协商交易"))!;
    select(trade.querySelector<HTMLSelectElement>("select")!, "npc-1");
    input(trade.querySelector<HTMLInputElement>('input[placeholder^="想要的物品"]')!, "绳子");
    await nextTick();
    let resolve!: (value: unknown) => void;
    game.negotiateTrade.mockImplementation(() => new Promise(r => { resolve = r; }));
    button(trade, "协商").click(); await nextTick();
    expect(button(trade, "协商中…").disabled).toBe(true);
    expect(game.negotiateTrade).toHaveBeenCalledTimes(1);
    select(trade.querySelector<HTMLSelectElement>("select")!, "npc-2");
    resolve({ ok: true, deal: { decision: "accept", line: "过期交易", terms: {} } });
    await flush();
    expect(trade.textContent).not.toContain("过期交易");
    game.npcsHere = [{ id: "npc-2", name: "乙" }]; await nextTick();
    expect(root.querySelector<HTMLSelectElement>("#talk-npc")!.value).toBe("");
    app.unmount();
  });

  it("新剧情很长时跟随底部，用户向上回看时保持位置", async () => {
    const { app, root, game } = mountGame(); await flush();
    const stream = root.querySelector<HTMLElement>(".stream")!;
    Object.defineProperty(stream, "scrollHeight", { configurable: true, get: () => stream.querySelectorAll(".entry").length * 1000 });
    Object.defineProperty(stream, "clientHeight", { configurable: true, value: 200 });
    stream.scrollTop = 800;
    game.entries.push(entry("entry-2")); await flush();
    expect(stream.scrollTop).toBe(2000);
    stream.scrollTop = 0;
    game.entries.push(entry("entry-3")); await flush();
    expect(stream.scrollTop).toBe(0);
    app.unmount();
  });
});
