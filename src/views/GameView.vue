<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import {
  Swords,
  MapPin,
  Users,
  Backpack,
  ScrollText,
  Footprints,
  MessageCircle,
  Moon,
  Crosshair,
  Coins,
  Search,
  Sparkles,
  Square,
  RotateCw,
  AlertTriangle,
  Terminal,
  Compass,
  Wand2,
} from "@lucide/vue";
import { useGameStore } from "@/app/stores/game";
import { routeTimeline } from "@/app/timeline-route";
import type { TradeDeal } from "@/modules/ai/trade-service";
import type { CombatMode } from "@/types/combat-session";
import { useTutorialStore } from "@/app/stores/tutorial";
import { useGoalGuidance } from "@/app/composables/useGoalGuidance";
import { useToast } from "@/app/composables/useToast";
import PluginPanelHost from "@/components/plugin/PluginPanelHost.vue";
import TokenUsagePanel from "@/components/game/TokenUsagePanel.vue";
import SkillPanel from "@/components/game/SkillPanel.vue";
import LootPanel from "@/components/game/LootPanel.vue";
import GodModePanel from "@/components/game/GodModePanel.vue";
import TutorialCard from "@/components/guidance/TutorialCard.vue";
import CurrentGoalCard from "@/components/guidance/CurrentGoalCard.vue";
import RecommendedActions from "@/components/guidance/RecommendedActions.vue";
import type { RecommendedAction } from "@/types/guidance";
import { favorabilityOf, favorabilityTier, type FavorabilityTier, type FavorabilityTierDef } from "@/modules/relations/favorability";

const route = useRoute();
const router = useRouter();
const game = useGameStore();
/** 剧情流容器（自动滚动目标） */
const streamRef = ref<HTMLElement | null>(null);

/**
 * 自动滚到最新剧情（修复「主要剧情栏不会自动滚动」）：
 * - 新条目 / 流式增量（revision）都会触发；
 * - 只在用户贴近底部时跟随，避免打断向上回看历史；
 * - 首次加载强制落到底部。
 */
function scrollStreamToBottom(): void {
  const el = streamRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

watch(
  () => [game.entries.length, game.revision] as const,
  async () => {
    // The watcher runs before Vue patches the stream: measure the old content,
    // since a single long update can otherwise make a bottom-pinned reader
    // appear to have scrolled up.
    const el = streamRef.value;
    const follow = !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 160;
    await nextTick();
    if (follow && streamRef.value === el) scrollStreamToBottom();
  },
);

// The game loads asynchronously, so the stream may not exist at mount time.
watch(streamRef, async (el) => {
  if (!el) return;
  await nextTick();
  if (streamRef.value === el) scrollStreamToBottom();
});

/** 台词说话人名字：找不到角色时显示「某人」，不要把内部 id 直接亮给玩家 */
function speakerName(characterId: string): string {
  return game.characters.find((c) => c.id === characterId)?.name ?? "某人";
}

// ===== 叙事流虚拟滚动 / 窗口化渲染（避免百回合以上长会话 DOM 膨胀） =====
const STREAM_PAGE_SIZE = 40;
const historyWindowSize = ref(STREAM_PAGE_SIZE);
const showAllHistory = ref(false);

const displayedTimelineEntries = computed(() => {
  if (showAllHistory.value || game.entries.length <= historyWindowSize.value) {
    return game.entries;
  }
  return game.entries.slice(-historyWindowSize.value);
});

const hasHiddenTimelineEntries = computed(() => {
  return historyGrouping.value === "timeline" && !showAllHistory.value && game.entries.length > historyWindowSize.value;
});

async function loadMoreHistory(step = STREAM_PAGE_SIZE): Promise<void> {
  const el = streamRef.value;
  const prevScrollHeight = el?.scrollHeight ?? 0;
  const prevScrollTop = el?.scrollTop ?? 0;
  historyWindowSize.value = Math.min(historyWindowSize.value + step, game.entries.length);
  await nextTick();
  if (el) {
    el.scrollTop = prevScrollTop + (el.scrollHeight - prevScrollHeight);
  }
}

const streamGroups = computed(() => {
  if (historyGrouping.value === "timeline") {
    return displayedTimelineEntries.value.map((entry) => ({ key: entry.id, label: "", entries: [entry] }));
  }
  const groups = new Map<string, { key: string; label: string; entries: typeof game.entries }>();
  for (const entry of game.entries) {
    let key: string;
    let label: string;
    if (historyGrouping.value === "location") {
      key = entry.locationId ?? "unknown-location";
      label = game.world?.locations.find((location) => location.id === entry.locationId)?.name ?? "未知地点";
    } else {
      const characterId = [...new Set([...(entry.targetCharacterIds ?? []), ...entry.dialogue.map((line) => line.characterId)])][0];
      key = characterId ?? "no-character";
      label = characterId ? `${speakerName(characterId)} 的交谈与行动` : "没有指定人物的行动";
    }
    const group = groups.get(key) ?? { key, label, entries: [] as typeof game.entries };
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups.values()];
});
const talkNpc = computed(() => game.npcsHere.find((npc) => npc.id === talkNpcId.value) ?? null);
const talkTurnCount = computed(() => game.entries.filter((entry) => entry.targetCharacterIds?.includes(talkNpcId.value)).length);

function useQuickPrompt(text: string): void {
  playerMessage.value = text;
  document.getElementById("player-message")?.focus();
}

const tutorial = useTutorialStore();
const { goal, recommendations } = useGoalGuidance();
const { showError } = useToast();

const restHours = ref(1);
const actionTab = ref<"act" | "skills" | "people" | "items" | "extensions">("act");
const talkNpcId = ref("");
const playerMessage = ref("");
const freeformIntent = ref("");
const privateRoomName = ref("");
const intentTargetId = ref("");
const customType = ref("");
const customParams = ref("{}");
const historyGrouping = ref<"timeline" | "character" | "location">("timeline");

const worldId = computed(() => route.params.worldId as string);

async function keepCombatInDedicatedView(): Promise<void> {
  if (game.inCombat && route.name !== "combat") {
    await router.replace({ name: "combat", params: { worldId: worldId.value } });
  }
}

watch(() => game.inCombat, () => void keepCombatInDedicatedView(), { flush: "post" });

watch([worldId, () => route.query.timeline], async ([id]) => {
  if (id) {
    await game.ensureGame(id, routeTimeline(route, id));
    await keepCombatInDedicatedView();
  }
}, { immediate: true });

const consumables = computed(() =>
  (game.player?.inventory ?? [])
    .map((slot) => ({ slot, def: game.world?.items.find((i) => i.id === slot.itemId) }))
    .filter((x) => x.def?.consumable),
);

const currencies = computed(() =>
  Object.entries(game.player?.currencies ?? {}).map(([id, amount]) => ({
    id,
    amount,
    name: game.world?.currencies.find((c) => c.id === id)?.name ?? id,
  })),
);

const nonConsumables = computed(() =>
  (game.player?.inventory ?? [])
    .map((slot) => ({ slot, def: game.world?.items.find((i) => i.id === slot.itemId) }))
    .filter((x) => !x.def?.consumable),
);

async function run(type: string, parameters: Record<string, unknown> = {}, targetIds: string[] = []): Promise<boolean> {
  // P2-4 防连点：结算未完成时的重复点击直接忽略（不产生第二个回合）
  if (game.submitting) return false;
  const result = await game.submitAction(type, parameters, targetIds);
  if (!result.ok) showError(result.error ?? "行动失败");
  return result.ok;
}

async function enterPrivateScene(): Promise<void> {
  const name = privateRoomName.value.trim();
  if (!name || !game.npcsHere.some((npc) => npc.id === intentTargetId.value)) return;
  if (await run("private_scene", { name }, [intentTargetId.value])) privateRoomName.value = "";
}

async function sendMessage(): Promise<void> {
  const message = playerMessage.value.trim();
  if (!talkNpcId.value || !game.npcsHere.some((npc) => npc.id === talkNpcId.value) || !message) return;
  if (await run("talk", { message }, [talkNpcId.value])) playerMessage.value = "";
}

async function submitIntent(): Promise<void> {
  const intent = freeformIntent.value.trim();
  if (!intent) return;
  if (await run("attempt", { intent }, intentTargetId.value ? [intentTargetId.value] : [])) freeformIntent.value = "";
}

// ===== 协商交易 =====
const tradeNpcId = ref<string | null>(null);
const tradeWantId = ref<string | null>(null);
const tradeWantQty = ref(1);
const tradeGold = ref(0);
const tradeService = ref("");
const tradeOfferItemId = ref<string | null>(null);
const tradeOfferItemQty = ref(1);
/** 自定义想要的物品（直接打字，世界物品表里没有也行） */
const tradeWantText = ref("");
/** 想换的「人」：从在场 NPC 里选，或直接描述 */
const tradeWantNpcId = ref<string | null>(null);
const tradeWantCharDesc = ref("");
const tradeDeal = ref<TradeDeal | null>(null);
const tradeError = ref<string | null>(null);
const tradeWarnings = ref<string[]>([]);
const tradeNegotiating = ref(false);
let tradeVersion = 0;

function invalidateTrade(): void {
  tradeVersion += 1;
  tradeDeal.value = null;
  tradeError.value = null;
  tradeWarnings.value = [];
}

// Changing any offer invalidates both an existing deal and an in-flight result.
watch(
  [tradeNpcId, tradeWantId, tradeWantQty, tradeGold, tradeOfferItemId, tradeOfferItemQty, tradeService, tradeWantText, tradeWantNpcId, tradeWantCharDesc],
  invalidateTrade,
  { flush: "sync" },
);

watch(
  () => [worldId.value, game.timelineId, game.player?.locationId, game.npcsHere.map((npc) => npc.id).join("\u0000")] as const,
  (current, previous) => {
    if (talkNpcId.value && !game.npcsHere.some((npc) => npc.id === talkNpcId.value)) talkNpcId.value = "";
    if (tradeNpcId.value && !game.npcsHere.some((npc) => npc.id === tradeNpcId.value)) tradeNpcId.value = null;
    if (tradeWantNpcId.value && !game.npcsHere.some((npc) => npc.id === tradeWantNpcId.value)) tradeWantNpcId.value = null;
    if (current[0] !== previous[0] || current[1] !== previous[1] || current[2] !== previous[2]) {
      talkNpcId.value = "";
      tradeNpcId.value = null;
      tradeWantNpcId.value = null;
      invalidateTrade();
    }
  },
  { flush: "sync" },
);

watch(tradeNpcId, (npcId) => {
  if (npcId && tradeWantNpcId.value === npcId) tradeWantNpcId.value = null;
}, { flush: "sync" });

const tradeTermsText = computed(() => {
  const deal = tradeDeal.value;
  if (!deal) return "";
  const name = (id: string): string => game.world?.items.find((i) => i.id === id)?.name ?? (deal.itemDraft?.itemId === id ? deal.itemDraft.name : id);
  const characterName = (id: string): string => game.characters.find((c) => c.id === id)?.name ?? (deal.characterDraft?.newNpcId === id ? deal.characterDraft.name : id);
  const parts: string[] = [];
  if (deal.terms.giveGold) parts.push(`你付 ${deal.terms.giveGold} 金币`);
  for (const t of deal.terms.giveItems ?? []) parts.push(`你给 ${name(t.itemId)}×${t.quantity}`);
  if (deal.terms.receiveGold) parts.push(`对方给你 ${deal.terms.receiveGold} 金币`);
  for (const t of deal.terms.receiveItems ?? []) parts.push(`对方给你 ${name(t.itemId)}×${t.quantity}`);
  for (const id of deal.terms.giveCharacters ?? []) parts.push(`${characterName(id)} 离开队伍`);
  for (const id of deal.terms.receiveCharacters ?? []) parts.push(`${characterName(id)} 加入队伍`);
  if (deal.promise?.rewardGold) parts.push(`达成承诺后获得 ${deal.promise.rewardGold} 金币`);
  for (const t of deal.promise?.rewardItems ?? []) parts.push(`达成承诺后获得 ${name(t.itemId)}×${t.quantity}`);
  return `条款：${parts.join("；") || "无明确条款"}`;
});

const tradeTriggerText = computed(() => {
  const deal = tradeDeal.value;
  const trigger = deal?.promise?.trigger;
  if (!deal || !trigger?.targetId) return "";
  const id = trigger.targetId;
  if (trigger.kind === "reach") return `完成条件：前往 ${game.world?.locations.find((l) => l.id === id)?.name ?? id}`;
  if (trigger.kind === "collect") return `完成条件：持有 ${game.world?.items.find((i) => i.id === id)?.name ?? (deal.itemDraft?.itemId === id ? deal.itemDraft.name : id)} ×${trigger.required ?? 1}`;
  const name = game.characters.find((c) => c.id === id)?.name ?? (deal.characterDraft?.newNpcId === id ? deal.characterDraft.name : id);
  return `完成条件：${trigger.kind === "talk" ? "与其交谈" : "击杀目标"}（${name}）`;
});

async function negotiate(): Promise<void> {
  if (!tradeNpcId.value || tradeNegotiating.value || game.submitting || !game.npcsHere.some((npc) => npc.id === tradeNpcId.value)) return;
  tradeError.value = null;
  tradeWarnings.value = [];
  tradeDeal.value = null;
  const quantity = Math.max(1, tradeWantQty.value || 1);
  // 交易标的优先级：指定的「人」→ 描述的人 → 选中的物品 → 描述的物品
  const want = tradeWantNpcId.value
    ? { characterId: tradeWantNpcId.value, quantity: 1 }
    : tradeWantCharDesc.value.trim()
      ? { characterDescription: tradeWantCharDesc.value.trim(), quantity: 1 }
      : tradeWantId.value
        ? { itemId: tradeWantId.value, quantity }
        : { description: tradeWantText.value.trim(), quantity };
  if (!want.itemId && !want.characterId && !("description" in want && want.description) && !("characterDescription" in want && want.characterDescription)) {
    tradeError.value = "先说明你想要什么（物品或人）";
    return;
  }
  const version = tradeVersion;
  const npcId = tradeNpcId.value;
  tradeNegotiating.value = true;
  try {
    const result = await game.negotiateTrade(npcId, want, {
      gold: Math.max(0, tradeGold.value || 0),
      items: tradeOfferItemId.value ? [{ itemId: tradeOfferItemId.value, quantity: Math.max(1, tradeOfferItemQty.value || 1) }] : undefined,
      service: tradeService.value.trim() || undefined,
    });
    if (version !== tradeVersion || !game.npcsHere.some((npc) => npc.id === npcId)) return;
    if (!result.ok || !result.deal) {
      tradeError.value = result.error ?? "协商失败";
      return;
    }
    tradeDeal.value = result.deal;
    tradeWarnings.value = result.dropped ?? [];
    if (result.deal.decision === "refuse") {
      tradeError.value = `对方拒绝了：${result.deal.line}${result.deal.reason ? `（${result.deal.reason}）` : ""}`;
    }
  } catch (error) {
    if (version === tradeVersion) tradeError.value = (error as Error).message || "协商失败";
  } finally {
    tradeNegotiating.value = false;
  }
}

async function acceptTrade(): Promise<void> {
  if (!tradeNpcId.value || !tradeDeal.value || !game.npcsHere.some((npc) => npc.id === tradeNpcId.value)) return;
  const result = await game.acceptTradeDeal(tradeNpcId.value, tradeDeal.value);
  if (!result.ok) tradeError.value = result.error ?? "成交失败";
  else tradeDeal.value = null;
}

const battleMode = ref<CombatMode | "world">("world");
const battleIncludeAllies = ref(true);
const battleTargets = ref<string[]>([]);
const availableOpponents = computed(() => game.npcsHere.filter((npc) => npc.hp > 0 && npc.actionState !== "incapacitated" && npc.actionState !== "dead" && (battleMode.value === "sparring" || !game.partyMembers.some((member) => member.id === npc.id))));
watch(availableOpponents, (opponents) => {
  const available = new Set(opponents.map((npc) => npc.id));
  battleTargets.value = battleTargets.value.filter((id) => available.has(id));
});

/** 开战：明确选择交锋性质、对手及是否带同队友。 */
async function startFight(enemyIds: string | string[]): Promise<void> {
  if (game.submitting) return;
  const result = await game.startCombat(Array.isArray(enemyIds) ? enemyIds : [enemyIds], {
    mode: battleMode.value === "world" ? undefined : battleMode.value,
    includeAllies: battleIncludeAllies.value,
  });
  if (!result.ok) showError(result.error ?? "无法开战");
  else await router.push({ name: "combat", params: { worldId: worldId.value } });
}

async function runCustom(): Promise<void> {
  if (!customType.value) return;
  let params: Record<string, unknown> = {};
  try {
    params = customParams.value ? (JSON.parse(customParams.value) as Record<string, unknown>) : {};
  } catch {
    showError("自定义参数不是合法 JSON");
    return;
  }
  await run(customType.value, params);
}

// ===== 新手教程 =====
/** 世界自带的教程步骤表（无 intro 的老世界为空数组） */
const tutorialSteps = computed(() => game.world?.intro?.tutorialSteps ?? []);
const tutorialStepIndex = computed(() => tutorial.currentStepIndex(tutorialSteps.value));
/** 当前教程步骤；已跳过 / 全部完成时为 null（TutorialCard 内部按 step 渲染与否） */
const currentTutorialStep = computed(() => {
  if (tutorial.skipped) return null;
  return tutorialStepIndex.value >= 0 ? tutorialSteps.value[tutorialStepIndex.value] ?? null : null;
});

// ===== 推荐行动（本地推导 + AI 建议合并） =====
/** 推荐行动去重键：actionType + targetIds + parameters（冲突时保留先入列表的 AI 项） */
function recKey(a: RecommendedAction): string {
  return `${a.actionType}|${a.targetIds.join(",")}|${JSON.stringify(a.parameters)}`;
}

/**
 * 合并去重排序规则：
 * 1. AI 建议只取**最后一条**叙事条目的 suggestedChoices（旧条目的建议已过期），priority=0 置顶；
 * 2. 本地推荐来自 useGoalGuidance（非空兜底），按 priority 升序稳定排序；
 * 3. 按 recKey 去重，AI 项先入列表故冲突时保留 AI 项；
 * 4. 上限 5 条。离线（未配置 AI）或 AI 未给建议时只剩本地推荐（本地推荐保证非空）。
 */
const displayedRecommendations = computed<RecommendedAction[]>(() => {
  const last = game.entries[game.entries.length - 1];
  const aiItems: RecommendedAction[] = game.aiEnabled
    ? (last?.suggestedChoices ?? []).map((c) => ({
        id: `ai:${c.id}`,
        label: c.text,
        actionType: c.actionType,
        parameters: c.parameters,
        targetIds: c.targetIds,
        priority: 0,
        reason: "AI 建议",
        steps: [],
        source: "ai",
      }))
    : [];
  const localItems = [...recommendations.value].sort((a, b) => a.priority - b.priority);
  const merged: RecommendedAction[] = [];
  const seen = new Set<string>();
  for (const item of [...aiItems, ...localItems]) {
    const key = recKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(item);
    if (merged.length >= 5) break;
  }
  return merged;
});

/** 推荐行动点击 → 复用现有 run（两段式步骤也直接执行对应步骤的行动） */
function onRun(payload: { actionType: string; parameters: Record<string, unknown>; targetIds: string[] }): void {
  if (payload.actionType === "start_combat") {
    void startFight(payload.targetIds);
    return;
  }
  void run(payload.actionType, payload.parameters, payload.targetIds);
}

function onRunStep(payload: { index: number; actionType: string; parameters: Record<string, unknown>; targetIds: string[] }): void {
  void run(payload.actionType, payload.parameters, payload.targetIds);
}

// ===== 教程高亮映射 =====
/** 当前步骤指引的 UI 区域（none / topbar-goal 不在本视图处理） */
const tutHighlight = computed(() => currentTutorialStep.value?.highlight ?? "none");
const hlGoal = computed(() => tutHighlight.value === "goal-card");
const hlRecommend = computed(() => tutHighlight.value === "suggested-actions");
const hlActionPanel = computed(() => tutHighlight.value === "action-panel");
const hlStream = computed(() => tutHighlight.value === "stream");
const hlQuestLink = computed(() => tutHighlight.value === "quest-link");
</script>

<template>
  <div class="game-view">
    <div v-if="game.loading" class="empty-state">正在加载世界…</div>
    <div v-else-if="game.error" class="empty-state panel">
      <AlertTriangle :size="36" />
      <p>{{ game.error }}</p>
    </div>

    <template v-else-if="game.isReady">
      <!-- 左栏：场景与状态 -->
      <aside class="col col-left panel">
        <!-- 新手教程卡（未跳过且有当前步骤时显示） -->
        <TutorialCard
          :step="currentTutorialStep"
          :step-index="tutorialStepIndex"
          :step-count="tutorialSteps.length"
          @next="tutorial.next(worldId, tutorialSteps)"
          @prev="tutorial.prev(worldId, tutorialSteps)"
          @skip="tutorial.skip(worldId)"
        />
        <!-- 当前目标卡（含目标地点/NPC 跳转链与「查看全部任务」链接） -->
        <div class="goal-wrap" :class="{ 'tut-hl': hlGoal }">
          <CurrentGoalCard :goal="goal" :world-id="worldId" :world="game.world" :characters="game.characters" />
        </div>
        <h2><MapPin :size="16" /> {{ game.playerLocation?.name ?? "未知地点" }}</h2>
        <p class="hint">{{ game.playerLocation?.description }}</p>
        <div class="stat-grid">
          <div class="stat"><span class="hint">生命</span><strong>{{ game.player?.hp }}/{{ game.player?.maxHp }}</strong></div>
          <div class="stat"><span class="hint">魔力</span><strong>{{ game.player?.mp }}/{{ game.player?.maxMp }}</strong></div>
          <div class="stat"><span class="hint">体力</span><strong>{{ game.player?.stamina }}/{{ game.player?.maxStamina }}</strong></div>
          <div class="stat"><span class="hint">等级</span><strong>Lv{{ game.player?.level }}</strong></div>
        </div>
        <h3 :class="{ 'tut-hl': hlQuestLink }"><ScrollText :size="15" /> 进行中的任务</h3>
        <ul class="quest-list">
          <li v-for="q in game.activeQuests" :key="q.id">{{ q.title }}</li>
          <li v-if="game.activeQuests.length === 0" class="hint">暂无</li>
        </ul>
        <GodModePanel />
      </aside>

      <!-- 中栏：叙事流 -->
      <main class="col col-center panel" :class="{ 'tut-hl': hlStream }">
        <header class="stream-head">
          <div class="stream-head-meta">
            <span>第 {{ game.turnCount }} 回合 · 世界时间 {{ game.worldTime }}</span>
            <RouterLink
              :to="{ name: 'god', params: { worldId } }"
              class="chip chip-clickable chip-god"
              :class="game.world?.godMode?.enabled ? 'chip-accent' : 'chip-ghost'"
              title="前往独立 God 模式控制台"
            >
              <Wand2 :size="12" /> God 模式{{ game.world?.godMode?.enabled ? "（已生效）" : "" }}
            </RouterLink>
          </div>
          <div class="stream-head-status">
            <span v-if="game.submitting" class="chip chip-warning">结算中…</span>
            <span v-else-if="game.generating" class="chip chip-info"><Sparkles :size="12" /> AI 生成中…</span>
          </div>
        </header>
        <div v-if="game.currentEnding" class="ending-banner">
          <Sparkles :size="14" />
          <div>
            <strong>结局 · {{ game.currentEnding.name }}</strong>
            <p>{{ game.currentEnding.description }}</p>
          </div>
        </div>
        <div class="history-controls" aria-label="历史记录分组">
          <span class="hint">历史显示</span>
          <button class="btn btn-ghost btn-sm" :aria-pressed="historyGrouping === 'timeline'" @click="historyGrouping = 'timeline'">时间线</button>
          <button class="btn btn-ghost btn-sm" :aria-pressed="historyGrouping === 'character'" @click="historyGrouping = 'character'">按人物折叠</button>
          <button class="btn btn-ghost btn-sm" :aria-pressed="historyGrouping === 'location'" @click="historyGrouping = 'location'">按地点折叠</button>
        </div>
        <div ref="streamRef" class="stream" role="region" aria-label="叙事与对白流">
          <div v-if="hasHiddenTimelineEntries" class="stream-window-banner" role="status">
            <span>已折叠较早历史（当前显示最新 {{ displayedTimelineEntries.length }} 条，共 {{ game.entries.length }} 条）</span>
            <div class="window-actions">
              <button class="btn btn-ghost btn-xs" @click="loadMoreHistory(40)">加载更早 40 条</button>
              <button class="btn btn-ghost btn-xs" @click="showAllHistory = true">展开全部</button>
            </div>
          </div>
          <div v-else-if="historyGrouping === 'timeline' && showAllHistory && game.entries.length > STREAM_PAGE_SIZE" class="stream-window-banner" role="status">
            <span>已展开全部 {{ game.entries.length }} 条历史记录</span>
            <div class="window-actions">
              <button class="btn btn-ghost btn-xs" @click="showAllHistory = false; historyWindowSize = STREAM_PAGE_SIZE">收起更早历史</button>
            </div>
          </div>
          <template v-for="group in streamGroups" :key="group.key">
            <details v-if="historyGrouping !== 'timeline'" class="history-group" :open="group.key === streamGroups[streamGroups.length - 1]?.key">
              <summary>{{ group.label }} · {{ group.entries.length }} 条记录</summary>
              <article v-for="entry in group.entries" :key="entry.id" class="entry">
                <p v-if="entry.sceneTitle" class="scene-title">{{ entry.sceneTitle }}</p>
                <p v-if="entry.playerMessage" class="player-message"><strong>你：</strong>{{ entry.playerMessage }}</p>
                <div v-if="entry.dialogue?.length" class="dialogue">
                  <p v-for="(line, i) in entry.dialogue" :key="i" class="dialogue-line">
                    <strong class="speaker">{{ speakerName(line.characterId) }}：</strong><span class="line-text">{{ line.text }}</span><span v-if="line.emotion" class="emotion">{{ line.emotion }}</span>
                  </p>
                </div>
                <p class="narration">{{ entry.narration }}</p>
                <div v-if="entry.suggestedChoices?.length" class="inline-choices" aria-label="对话后可选行动">
                  <button v-for="choice in entry.suggestedChoices" :key="choice.id" class="btn btn-sm" :disabled="game.submitting || game.generating" @click="onRun({ actionType: choice.actionType, parameters: choice.parameters, targetIds: choice.targetIds })">{{ choice.text }}</button>
                </div>
              </article>
            </details>
            <template v-else>
              <article v-for="entry in group.entries" :key="entry.id" class="entry">
                <p v-if="entry.sceneTitle" class="scene-title">{{ entry.sceneTitle }}</p>
                <p v-if="entry.playerMessage" class="player-message"><strong>你：</strong>{{ entry.playerMessage }}</p>
                <div v-if="entry.dialogue?.length" class="dialogue">
                  <p v-for="(line, i) in entry.dialogue" :key="i" class="dialogue-line">
                    <strong class="speaker">{{ speakerName(line.characterId) }}：</strong><span class="line-text">{{ line.text }}</span><span v-if="line.emotion" class="emotion">{{ line.emotion }}</span>
                  </p>
                </div>
                <p class="narration">{{ entry.narration }}</p>
                <div v-if="entry.suggestedChoices?.length" class="inline-choices" aria-label="对话后可选行动">
                  <button v-for="choice in entry.suggestedChoices" :key="choice.id" class="btn btn-sm" :disabled="game.submitting || game.generating" @click="onRun({ actionType: choice.actionType, parameters: choice.parameters, targetIds: choice.targetIds })">{{ choice.text }}</button>
                </div>
              </article>
            </template>
          </template>
          <article v-if="game.generating && game.generationPreview" class="entry stream-preview" aria-live="polite">
            <p class="scene-title">本轮处理中 · 已完成内容</p>
            <div v-if="game.generationPreview.dialogue.length" class="dialogue">
              <p v-for="(line, i) in game.generationPreview.dialogue" :key="i" class="dialogue-line">
                <strong class="speaker">{{ speakerName(line.characterId) }}：</strong><span class="line-text">{{ line.text }}</span><span v-if="line.emotion" class="emotion">{{ line.emotion }}</span>
              </p>
            </div>
            <p v-if="game.generationPreview.narration" class="narration">{{ game.generationPreview.narration }}</p>
            <p v-else class="hint">旁白正在生成…</p>
          </article>
          <p v-if="game.entries.length === 0" class="hint">冒险尚未开始。选择右侧的行动开始吧。</p>
        </div>
        <footer class="stream-actions">
          <button class="btn btn-sm" :disabled="!game.generating" @click="game.stopGeneration()"><Square :size="13" /> 停止</button>
          <button class="btn btn-sm" :disabled="game.generating || game.entries.length === 0" @click="game.retryNarration()">
            <RotateCw :size="13" /> 重试叙事
          </button>
          <span class="hint">{{ game.aiEnabled ? "已配置 AI 叙事" : "离线本地叙事（未配置 AI）" }}</span>
        </footer>
      </main>

      <!-- 右栏：行动 -->
      <aside class="col col-right panel" :class="{ 'tut-hl': hlActionPanel }">
        <h2><Swords :size="16" /> 行动</h2>
        <LootPanel v-if="game.pendingLoot.length" />
        <div class="action-tabs" role="tablist" aria-label="行动分类">
          <button class="action-tab" role="tab" :aria-selected="actionTab === 'act'" @click="actionTab = 'act'">行动</button>
          <button class="action-tab" role="tab" :aria-selected="actionTab === 'skills'" @click="actionTab = 'skills'">技能（{{ (game.playerSkills ?? []).length }}）</button>
          <button class="action-tab" role="tab" :aria-selected="actionTab === 'people'" @click="actionTab = 'people'">人物</button>
          <button class="action-tab" role="tab" :aria-selected="actionTab === 'items'" @click="actionTab = 'items'">背包</button>
          <button class="action-tab" role="tab" :aria-selected="actionTab === 'extensions'" @click="actionTab = 'extensions'">扩展</button>
        </div>

        <div :inert="game.submitting || game.generating" :aria-busy="game.submitting || game.generating">
          <section v-if="actionTab === 'act'" class="action-group" :class="{ 'tut-hl': hlRecommend }">
            <h3><Compass :size="14" /> 推荐行动</h3>
            <RecommendedActions :items="displayedRecommendations" :busy="game.generating || game.submitting"
              @run="onRun" @run-step="onRunStep" />
          </section>

          <!-- 待确认提议（confirm 级 AI 提议事件；确认后才落地） -->
          <section v-if="actionTab === 'act' && game.proposals.length > 0" class="action-group">
            <h3><AlertTriangle :size="14" /> 待确认提议</h3>
            <div v-for="p in game.proposals" :key="p.id" class="proposal-card">
              <p class="proposal-prompt">{{ p.confirmPrompt }}</p>
              <p class="hint">{{ p.event.type }} · {{ p.event.reason }}</p>
              <div class="chips">
                <button class="btn btn-primary btn-sm" :disabled="game.generating || game.submitting" @click="void game.confirmProposal(p.id)">确认执行</button>
                <button class="btn btn-ghost btn-sm" @click="void game.rejectProposal(p.id)">拒绝</button>
              </div>
            </div>
            <button class="btn btn-ghost btn-sm" @click="void game.rejectAllProposals()">全部拒绝</button>
          </section>

          <section v-if="actionTab === 'act'" class="action-group">
            <h3><Footprints :size="14" /> 移动</h3>
            <div class="chips">
              <button v-for="loc in game.reachableLocations" :key="loc.id" class="btn btn-sm" @click="run('move', { toLocationId: loc.id })">
                {{ loc.name }}
              </button>
              <span v-if="game.reachableLocations.length === 0" class="hint">无相邻地点</span>
            </div>
          </section>

        <!-- 队伍：招募队友 / 召唤随从 / 离队（招募需对方在场，召唤把队友唤到身边） -->
        <section v-if="actionTab === 'people'" class="action-group">
          <h3><Users :size="14" /> 队伍（{{ game.partyMembers.length }}）</h3>
          <ul v-if="game.partyMembers.length > 0" class="party-list">
            <li v-for="m in game.partyMembers" :key="m.id">
              <span class="party-name">{{ m.name }}</span>
              <span class="hint">Lv{{ m.level }} · HP {{ m.hp }}/{{ m.maxHp }}</span>
              <span class="chip" :class="m.locationId === game.player?.locationId ? 'chip-success' : 'chip-warning'">
                {{ m.locationId === game.player?.locationId ? "在身边" : "在别处" }}
              </span>
              <button
                v-if="m.locationId !== game.player?.locationId"
                class="btn btn-sm"
                :disabled="game.submitting"
                :title="`把 ${m.name} 唤到身边（表现形式由世界观决定）`"
                @click="run('summon_companion', { characterId: m.id, minutes: 15 })"
              >
                <Sparkles :size="13" /> 召唤
              </button>
              <button class="btn btn-ghost btn-sm" :disabled="game.submitting" @click="run('dismiss_companion', { characterId: m.id })">
                离队
              </button>
            </li>
          </ul>
          <p v-else class="hint">队伍为空。与在场的 NPC 交谈后可以招募他为队友。</p>

          <template v-if="game.recruitableNpcs.length > 0">
            <p class="hint">可招募（在同一地点）：</p>
            <div class="chips">
              <button
                v-for="npc in game.recruitableNpcs"
                :key="npc.id"
                class="btn btn-sm"
                :disabled="game.submitting"
                @click="run('recruit_companion', { characterId: npc.id })"
              >
                <Users :size="13" /> 招募 {{ npc.name }}
              </button>
            </div>
          </template>
        </section>

        <section v-if="actionTab === 'people'" class="action-group">
          <h3><MessageCircle :size="14" /> 交谈</h3>
          <template v-if="game.npcsHere.length">
            <label class="field-label" for="talk-npc">和谁说</label>
            <select id="talk-npc" v-model="talkNpcId" class="select">
              <option value="">选择在场人物</option>
              <option v-for="npc in game.npcsHere" :key="npc.id" :value="npc.id">{{ npc.name }}</option>
            </select>
            <div v-if="talkNpc" class="talk-session">
              <div><strong>正在和 {{ talkNpc.name }} 交谈</strong><span class="hint">已进行 {{ talkTurnCount }} 轮，可继续追问</span></div>
              <button class="btn btn-ghost btn-sm" :disabled="game.submitting || game.generating" @click="talkNpcId = ''">结束交谈</button>
            </div>
            <div v-if="talkNpc" class="quick-dialogue" aria-label="快捷对话">
              <button class="btn btn-ghost btn-sm" :disabled="game.submitting || game.generating" @click="useQuickPrompt('你刚才提到的事，能再说具体些吗？')">追问刚才的话</button>
              <button class="btn btn-ghost btn-sm" :disabled="game.submitting || game.generating" @click="useQuickPrompt('你怎么看这件事？')">询问看法</button>
              <button class="btn btn-ghost btn-sm" :disabled="game.submitting || game.generating" @click="useQuickPrompt('你愿意和我一起行动吗？')">邀请同行</button>
            </div>
            <label class="field-label" for="player-message">你想怎么说</label>
            <textarea id="player-message" v-model="playerMessage" class="textarea" rows="3" maxlength="500" placeholder="用自己的话表达。NPC 会根据关系、性格和谈话内容回应。" @keydown.ctrl.enter.prevent="sendMessage" />
            <div class="chips"><button class="btn btn-primary btn-sm" :disabled="!talkNpc || !playerMessage.trim() || game.submitting" @click="sendMessage">发送</button><span class="hint">Ctrl + Enter 发送</span></div>
          </template>
          <p v-else class="hint">此地暂时无人。你可以探索其他地点，也可以用自由行动描述想做的事。</p>
        </section>

        <!-- 协商交易：提出想要的物品 + 愿意付出的金币/物品/劳动，由 AI 扮演 NPC 谈条件 -->
        <section v-if="actionTab === 'people'" class="action-group">
          <h3><Coins :size="14" /> 协商交易</h3>
          <template v-if="tradeDeal">
            <p class="hint">「{{ tradeDeal.line }}」</p>
            <p class="hint">{{ tradeTermsText }}</p>
            <p v-if="tradeDeal.promise" class="hint">对方要求：{{ tradeDeal.promise.description }}</p>
            <p v-if="tradeTriggerText" class="hint">{{ tradeTriggerText }}</p>
            <p v-if="tradeDeal.reason" class="hint">理由：{{ tradeDeal.reason }}</p>
            <p v-for="(warning, index) in tradeWarnings" :key="index" class="hint">未采用：{{ warning }}</p>
            <p v-if="tradeError" class="error-text"><AlertTriangle :size="13" /> {{ tradeError }}</p>
            <div class="chips">
              <button class="btn btn-primary btn-sm" :disabled="game.submitting || tradeDeal.decision === 'refuse'" @click="acceptTrade">成交</button>
              <button class="btn btn-ghost btn-sm" @click="tradeDeal = null">算了</button>
            </div>
          </template>
          <template v-else>
            <div class="chips">
              <select v-model="tradeNpcId" class="select" aria-label="交易对象">
                <option :value="null">选择 NPC</option>
                <option v-for="n in game.npcsHere" :key="`t-${n.id}`" :value="n.id">{{ n.name }}</option>
              </select>
              <select v-model="tradeWantId" class="select" aria-label="想要的物品">
                <option :value="null">我想要的物品</option>
                <option v-for="i in game.world?.items ?? []" :key="`w-${i.id}`" :value="i.id">{{ i.name }}</option>
              </select>
              <input v-model.number="tradeWantQty" class="input trade-num" type="number" min="1" max="99" aria-label="想要的物品数量" />
              <input v-model.number="tradeGold" class="input trade-num" type="number" min="0" placeholder="金币" aria-label="愿意支付的金币" />
              <input v-model="tradeService" class="input" placeholder="或：愿意替他做的事（可选）" aria-label="愿意提供的服务" />
            </div>
            <div class="chips">
              <select v-model="tradeOfferItemId" class="select" aria-label="抵押背包物品（以物换物）">
                <option :value="null">不抵押物品（以物换物）</option>
                <option v-for="slot in game.player?.inventory ?? []" :key="`offer-${slot.itemId}`" :value="slot.itemId">
                  抵押：{{ game.world?.items.find((i) => i.id === slot.itemId)?.name ?? slot.itemId }}（持有 {{ slot.quantity }}）
                </option>
              </select>
              <input v-if="tradeOfferItemId" v-model.number="tradeOfferItemQty" class="input trade-num" type="number" min="1" max="99" placeholder="数量" aria-label="抵押数量" />
              <button class="btn btn-sm" :disabled="!tradeNpcId || game.submitting || tradeNegotiating" @click="negotiate">
                <Sparkles :size="13" /> {{ tradeNegotiating ? "协商中…" : "协商" }}
              </button>
            </div>
            <div class="chips">
              <input v-model="tradeWantText" class="input" placeholder="想要的物品（可直接打字，如「半截麻绳」）" aria-label="描述想要的物品" />
            </div>
            <div class="chips">
              <select v-model="tradeWantNpcId" class="select" aria-label="想要同行的人">
                <option :value="null">或者，想要一个人（选在场的人）</option>
                <option v-for="n in game.npcsHere.filter((x) => x.id !== tradeNpcId)" :key="`tn-${n.id}`" :value="n.id">
                  {{ n.name }}
                </option>
              </select>
              <input v-model="tradeWantCharDesc" class="input" placeholder="或描述这个人（如「你们这儿的猫娘」）" aria-label="描述想要同行的人" />
            </div>
            <p v-if="tradeError" class="error-text"><AlertTriangle :size="13" /> {{ tradeError }}</p>
            <p class="hint">AI 会按世界观与对方性格接受、还价或拒绝；条款里的物权转移仍由引擎校验（物品/金币必须真实持有）。</p>
          </template>
        </section>

        <!-- 战斗：回合制（按速度轮流行动，玩家行动后队友与敌人自动结算） -->
        <section v-if="actionTab === 'act'" class="action-group combat-panel">
          <h3><Crosshair :size="14" /> 战斗</h3>
          <label for="battle-mode">交锋性质</label>
          <select id="battle-mode" v-model="battleMode" class="select">
            <option value="world">遵循世界规则</option>
            <option value="lethal">生死战</option>
            <option value="sparring">点到为止的比试</option>
          </select>
          <label><input v-model="battleIncludeAllies" type="checkbox" /> 同地点队友参战</label>
          <p class="hint">比试可以选择队友作为对手，被击倒者不会致死，结束后恢复行动，不产生战利品；生死战可能导致角色死亡。</p>
          <div class="chips">
            <button
              v-for="npc in availableOpponents"
              :key="npc.id"
              class="btn btn-sm"
              :disabled="game.submitting"
              @click="startFight(npc.id)"
            >与 {{ npc.name }} 开战</button>
            <span v-if="availableOpponents.length === 0" class="hint">此地没有可交战的对手</span>
          </div>
          <div v-if="availableOpponents.length > 1">
            <p class="hint">多人交锋：勾选对手后开始。</p>
            <label v-for="npc in availableOpponents" :key="npc.id"><input v-model="battleTargets" type="checkbox" :value="npc.id" /> {{ npc.name }} </label>
            <button class="btn btn-sm" :disabled="game.submitting || battleTargets.length === 0" @click="startFight(battleTargets)">与所选对手交锋</button>
          </div>
          <p class="hint">进入独立战斗页面后才能下达战术指令；探索行动会在战斗结束后恢复。</p>
        </section>

        <section v-if="actionTab === 'act'" class="action-group">
          <h3><Moon :size="14" /> 休息</h3>
          <div class="inline">
            <input v-model.number="restHours" class="input" type="number" min="1" max="24" />
            <button class="btn btn-sm" @click="run('rest', { hours: restHours })">休息</button>
          </div>
        </section>

        <section v-if="actionTab === 'act' && game.availableQuests.length > 0" class="action-group">
          <h3><ScrollText :size="14" /> 接受任务</h3>
          <div class="chips">
            <button v-for="q in game.availableQuests" :key="q.id" class="btn btn-sm" @click="run('accept_quest', { questId: q.id })">{{ q.title }}</button>
          </div>
        </section>

        <section v-if="actionTab === 'act'" class="action-group">
          <h3><Search :size="14" /> 调查</h3>
          <div class="chips">
            <template v-for="q in game.activeQuests" :key="q.id">
              <button
                v-for="o in q.objectives.filter((x) => x.type === 'custom' && !x.completed)"
                :key="o.objectiveId"
                class="btn btn-sm"
                @click="run('investigate', { questId: q.id, objectiveId: o.objectiveId, progress: 1 })"
              >
                {{ o.description }}
              </button>
            </template>
          </div>
        </section>

        <section v-if="actionTab === 'items'" class="action-group">
          <h3><Coins :size="14" /> 资产与货币</h3>
          <div class="chips">
            <span v-for="c in currencies" :key="c.id" class="chip">
              <Coins :size="12" /> {{ c.name }} {{ c.amount }}
            </span>
            <span v-if="currencies.length === 0" class="hint">暂无货币</span>
          </div>

          <h3 style="margin-top: var(--space-3);"><Swords :size="14" /> 已穿戴装备</h3>
          <div v-if="(game.equippedGear ?? []).length > 0" class="chips">
            <div v-for="gear in (game.equippedGear ?? [])" :key="gear.slot" class="item-chip">
              <span>{{ gear.slot }}: <strong>{{ gear.name }}</strong></span>
              <button class="btn btn-ghost btn-sm" :disabled="game.submitting" @click="run('unequip', { slot: gear.slot })">卸下</button>
            </div>
          </div>
          <p v-else class="hint">当前未穿戴任何装备</p>

          <h3 style="margin-top: var(--space-3);"><Backpack :size="14" /> 消耗品</h3>
          <div v-if="consumables.length > 0" class="chips">
            <button v-for="c in consumables" :key="c.slot.itemId" class="btn btn-sm" :disabled="game.submitting" @click="run('use_item', { itemId: c.slot.itemId, quantity: 1 })">
              {{ c.def?.name }} ×{{ c.slot.quantity }}（使用）
            </button>
          </div>
          <p v-else class="hint">无可用消耗品</p>

          <h3 style="margin-top: var(--space-3);"><Backpack :size="14" /> 背包物品</h3>
          <div v-if="nonConsumables.length > 0" class="chips">
            <div v-for="item in nonConsumables" :key="item.slot.itemId" class="item-chip">
              <span>{{ item.def?.name ?? item.slot.itemId }} ×{{ item.slot.quantity }}</span>
              <button v-if="item.def?.equipSlot" class="btn btn-sm" :disabled="game.submitting" @click="run('equip', { itemId: item.slot.itemId })">装备</button>
            </div>
          </div>
          <p v-else-if="consumables.length === 0" class="hint">背包为空</p>

          <div style="margin-top: var(--space-3);">
            <RouterLink :to="{ name: 'inventory', params: { worldId } }" class="btn btn-ghost btn-sm">
              前往背包与装备页面 →
            </RouterLink>
          </div>
        </section>

        <section v-if="actionTab === 'act'" class="action-group">
          <h3><Sparkles :size="14" /> 自由行动</h3>
          <p class="hint">直接写下你打算做什么。世界会回应你的行动，规则引擎负责核实实际变化。</p>
          <select v-if="game.npcsHere.length" v-model="intentTargetId" class="select" aria-label="自由行动目标（可选）">
            <option value="">不指定人物</option>
            <option v-for="npc in game.npcsHere" :key="`intent-${npc.id}`" :value="npc.id">{{ npc.name }}</option>
          </select>
          <textarea v-model="freeformIntent" class="textarea" rows="3" maxlength="1000" placeholder="例如：我先不接委托，去酒馆找人打听昨晚的船。" @keydown.ctrl.enter.prevent="submitIntent" />
          <button class="btn btn-primary btn-sm" :disabled="!freeformIntent.trim() || game.submitting" @click="submitIntent">尝试行动</button>
          <div class="private-scene-controls">
            <label for="private-room-name" class="field-label">一起去附近的场所</label>
            <p class="hint">选择上方在场人物并确认同行；其他人在原处等候。离开后场所恢复开放。</p>
            <input id="private-room-name" v-model="privateRoomName" class="input" maxlength="30" placeholder="例如：隔壁房间" />
            <button class="btn btn-sm" :disabled="!privateRoomName.trim() || !game.npcsHere.some(npc => npc.id === intentTargetId) || game.submitting" @click="enterPrivateScene">确认单独前往</button>
          </div>
        </section>

        <section v-if="actionTab === 'extensions'" class="action-group">
          <h3><Terminal :size="14" /> 自定义行动（插件）</h3>
          <input v-model="customType" class="input" placeholder="行动类型，如 brew_elixir" />
          <textarea v-model="customParams" class="textarea" rows="2" placeholder='{"potency": 2}' />
          <button class="btn btn-sm" @click="runCustom">执行</button>
        </section>
        </div>

        <p v-if="game.lastError" class="error-text"><AlertTriangle :size="13" /> {{ game.lastError }}</p>

        <PluginPanelHost location="game-right" :revision="game.revision" />
      </aside>

      <TokenUsagePanel />
    </template>
  </div>
</template>

<style scoped>
.game-view {
  max-width: 1360px;
  height: calc(100dvh - var(--topbar-h) - var(--contextbar-h) - var(--statusbar-h) - var(--space-6) - 2px);
  margin: 0 auto;
  padding: var(--space-3) var(--space-5) 0;
  display: grid;
  grid-template-columns: minmax(210px, 250px) minmax(300px, 1fr) minmax(280px, 320px);
  grid-template-rows: minmax(0, 1fr);
  gap: var(--space-3);
  align-items: stretch;
  overflow: hidden;
}

.trade-num {
  width: 74px;
}

.item-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  padding: 2px 8px;
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
}

.action-tabs {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  margin: 0 0 var(--space-4);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-inset);
}

.action-tab {
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  padding: 7px 4px;
  cursor: pointer;
}

.action-tab[aria-selected="true"] {
  color: var(--text-primary);
  background: var(--bg-glass);
  box-shadow: 0 1px 3px rgb(0 0 0 / 22%);
}

.field-label {
  display: block;
  margin: 0 0 var(--space-1);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.action-group > .select,
.action-group > .textarea {
  width: 100%;
  margin-bottom: var(--space-2);
}

/* 队伍列表 */
.party-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.party-list li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  font-size: var(--text-sm);
}

.party-name {
  font-weight: 600;
}

.col {
  padding: var(--space-3);
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
}

.col-left h2,
.col-right h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-2);
}

.col-left h3 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  margin: var(--space-4) 0 var(--space-2);
}

.stat-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--space-2);
  margin: var(--space-3) 0;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: var(--space-2);
  background: var(--bg-inset);
  border-radius: var(--radius-sm);
}

.stat strong {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
}

.quest-list {
  margin: 0;
  padding-left: var(--space-4);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.col-center {
  display: flex;
  flex-direction: column;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.stream-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: var(--text-xs);
  color: var(--text-muted);
  padding-bottom: var(--space-2);
  border-bottom: 1px solid var(--border-subtle);
}

.stream-head-meta {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.stream-head-status {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}

.chip-god {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  text-decoration: none;
  font-size: var(--text-xs);
  cursor: pointer;
  transition: opacity 0.2s;
}

.chip-god:hover {
  opacity: 0.85;
}

.stream {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-4) 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.stream-window-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  background: var(--surface-subtle);
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-md);
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.window-actions {
  display: flex;
  gap: var(--space-2);
}

.ending-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  margin-top: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--border-accent);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
}

.ending-banner strong {
  font-size: var(--text-sm);
  color: var(--accent);
}

.ending-banner p {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.history-controls {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex-wrap: wrap;
  padding: 0 var(--space-2) var(--space-2);
}

.history-controls [aria-pressed="true"] {
  color: var(--text-primary);
  border-color: var(--border-accent);
  background: var(--surface-raised);
}

.history-group {
  margin-bottom: var(--space-2);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}

.history-group > summary {
  padding: var(--space-2) var(--space-3);
  color: var(--text-secondary);
  cursor: pointer;
  font-size: var(--text-sm);
}

.history-group[open] > summary {
  border-bottom: 1px solid var(--border-subtle);
}

.history-group .entry {
  margin: 0;
  padding: var(--space-3);
}

.history-group .entry + .entry {
  border-top: 1px solid var(--border-subtle);
}

.player-message {
  margin: 0 0 var(--space-2);
  padding-left: var(--space-2);
  border-left: 2px solid var(--accent);
  color: var(--text-primary);
  line-height: var(--leading-relaxed);
}

.stream-preview {
  padding: var(--space-3);
  border: 1px dashed var(--border-accent);
  border-radius: var(--radius-md);
  background: var(--surface-raised);
}

.inline-choices,
.quick-dialogue {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1);
  margin-top: var(--space-2);
}

.talk-session {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-2);
  margin: var(--space-2) 0;
}

.talk-session > div {
  display: grid;
  gap: var(--space-1);
}

.entry {
  animation: fade-in var(--transition-base) ease both;
}

.scene-title {
  font-size: var(--text-xs);
  color: var(--accent);
  margin: 0 0 var(--space-1);
}

.narration {
  margin: 0;
  line-height: var(--leading-relaxed);
}

.dialogue {
  margin-top: var(--space-2);
  padding-left: var(--space-3);
  border-left: 2px solid var(--border-accent);
  color: var(--text-secondary);
  font-size: var(--text-sm);
}

.dialogue p {
  margin: 0 0 var(--space-1);
}

.dialogue-line {
  display: flex;
  align-items: baseline;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.dialogue-line .speaker {
  color: var(--text-primary);
  font-weight: 600;
  white-space: nowrap;
}

.dialogue-line .emotion {
  padding: 0 var(--space-1);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: var(--text-xs);
  white-space: nowrap;
}

.stream-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding-top: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.action-group {
  margin-bottom: var(--space-3);
}

.action-group h3 {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  font-size: var(--text-xs);
  color: var(--text-secondary);
  margin-bottom: var(--space-2);
  text-transform: uppercase;
  letter-spacing: 0.05em;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}

/* 待确认提议卡片：confirmPrompt + 事件摘要 + 确认/拒绝 */
.proposal-card {
  padding: var(--space-2);
  margin-bottom: var(--space-2);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-inset);
}

.proposal-card .proposal-prompt {
  margin: 0 0 var(--space-1);
  font-size: var(--text-sm);
}

.inline {
  display: flex;
  gap: var(--space-2);
}

.inline .input {
  max-width: 90px;
}

.error-text {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}

/* 教程步骤高亮：按 currentTutorialStep.highlight 标记对应区域根节点 */
.tut-hl {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
  border-radius: var(--radius-md);
}

@media (min-width: 861px) and (max-width: 1080px) {
  .game-view {
    grid-template-columns: minmax(185px, 210px) minmax(260px, 1fr) minmax(250px, 280px);
    padding-right: var(--space-3);
    padding-left: var(--space-3);
  }
}

@media (max-width: 860px) {
  .game-view {
    width: 100%;
    height: auto;
    min-height: calc(100dvh - var(--topbar-h) - var(--tabbar-h));
    padding: var(--space-3);
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto;
    overflow: visible;
  }
  .col { max-height: none; overflow: visible; }
  .col-center {
    height: min(66vh, 680px);
    min-height: 440px;
    overflow: hidden;
  }
}
</style>
