<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRoute, useRouter } from "vue-router";
import { Save, Download, CheckCircle2, AlertTriangle, ArrowLeft, MessageCircle } from "@lucide/vue";
import { Bot, Layers, ScrollText, Sparkles, Users, Wand2 } from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useToast } from "@/app/composables/useToast";
import { mainTimelineId, roleplayTimelineId } from "@/db/repositories/timelines-repository";
import { deepClone } from "@/utils/clone";
import { validateWorld, checkWorldLaunchable } from "@/modules/world";
import {
  DEFAULT_LOCATION_COUNT,
  DEFAULT_NPC_COUNT,
  MAX_LOCATION_COUNT,
  MAX_NPC_COUNT,
  completeWorldLore,
  mergeWorldCompletion,
  generateCompanions,
  generateLocations,
  generateNpcs,
  resolveGenerationConfig,
} from "@/modules/ai/world-gen-service";
import type { AiConfig } from "@/types/ai";
import type { WorldDefinition } from "@/types";
import WorldBasicSection from "@/components/world/WorldBasicSection.vue";
import WorldLoreSection from "@/components/world/WorldLoreSection.vue";
import WorldAttributesSection from "@/components/world/WorldAttributesSection.vue";
import WorldLocationsSection from "@/components/world/WorldLocationsSection.vue";
import WorldNpcsSection from "@/components/world/WorldNpcsSection.vue";
import WorldFactionsSection from "@/components/world/WorldFactionsSection.vue";
import WorldNarrativeSection from "@/components/world/WorldNarrativeSection.vue";
import WorldSkillsSection from "@/components/world/WorldSkillsSection.vue";
import WorldCombatRulesSection from "@/components/world/WorldCombatRulesSection.vue";
import WorldItemsSection from "@/components/world/WorldItemsSection.vue";
import WorldQuestsSection from "@/components/world/WorldQuestsSection.vue";
import WorldEndingsSection from "@/components/world/WorldEndingsSection.vue";
import WorldWeeklyQuestsSection from "@/components/world/WorldWeeklyQuestsSection.vue";

const route = useRoute();
const router = useRouter();
const store = useWorldStore();
const { showError, showSuccess } = useToast();

const sections = [
  { key: "basic", label: "基本" },
  { key: "lore", label: "世界观" },
  { key: "attributes", label: "属性" },
  { key: "skills", label: "技能" },
  { key: "combat", label: "战斗规则" },
  { key: "locations", label: "地点与连接" },
  { key: "npcs", label: "NPC 名册" },
  { key: "factions", label: "势力阵营" },
  { key: "items", label: "物品与装备" },
  { key: "quests", label: "任务" },
  { key: "endings", label: "结局" },
  { key: "weekly", label: "周目与周常" },
  { key: "ai", label: "AI 生成" },
  { key: "narrative", label: "叙事" },
  { key: "validate", label: "校验" },
] as const;

type SectionKey = (typeof sections)[number]["key"];

const activeSection = ref<SectionKey>("basic");
const draft = ref<WorldDefinition | null>(null);
const savedDraft = ref("");
const dirty = computed(() => !!draft.value && !!savedDraft.value && JSON.stringify(draft.value) !== savedDraft.value);
function beforeUnload(event: BeforeUnloadEvent): void {
  if (dirty.value) { event.preventDefault(); event.returnValue = ""; }
}
function canLeaveDraft(): boolean {
  if (dirty.value) return window.confirm("世界有未保存的修改，确定离开吗？");
  if (generating.value) return window.confirm("离开会中止当前生成，确定离开吗？");
  return true;
}
onBeforeRouteLeave(canLeaveDraft);
onBeforeRouteUpdate((to, from) =>
  (to.params.worldId === from.params.worldId && to.query.template === from.query.template) || canLeaveDraft(),
);
onMounted(() => window.addEventListener("beforeunload", beforeUnload));
onBeforeUnmount(() => window.removeEventListener("beforeunload", beforeUnload));

// ---- AI 生成（快捷建世界 / 地点 / NPC）----
const locationCount = ref(DEFAULT_LOCATION_COUNT);
const npcCount = ref(DEFAULT_NPC_COUNT);
/** 初始队友生成数量（默认 2） */
const companionCount = ref(2);
const generating = ref<"world" | "lore" | "locations" | "npcs" | null>(null);
/** 快捷建世界的提示词（可长可短：一句话或整段世界观设定） */
const worldBrief = ref("");
const generationStage = ref("");
const pendingLore = ref<WorldDefinition | null>(null);
const completionNotes = ref<string[]>([]);
let generationController: AbortController | null = null;
onBeforeUnmount(() => generationController?.abort());

function startGeneration(kind: NonNullable<typeof generating.value>): AbortController {
  const controller = new AbortController();
  generationController = controller;
  generating.value = kind;
  return controller;
}

function finishGeneration(controller: AbortController): void {
  if (generationController !== controller) return;
  generating.value = null;
  generationController = null;
}

async function runCompleteLore(): Promise<void> {
  const source = draft.value;
  if (!source || generating.value) return;
  const controller = startGeneration("lore");
  generationStage.value = "梳理已有设定，补全世界观与剧情骨架";
  pendingLore.value = null;
  try {
    const base = deepClone(source);
    const config = genConfig.value ?? (await resolveGenerationConfig(base.id));
    if (controller.signal.aborted) return;
    const result = await completeWorldLore({ world: base, brief: worldBrief.value, config, signal: controller.signal });
    if (controller.signal.aborted || draft.value !== source) return;
    pendingLore.value = result.world;
    completionNotes.value = [...result.notes, ...result.dropped];
    generationStage.value = "补全候选已生成，请审阅后采用";
    showSuccess("世界观补全完成，请审阅候选稿");
  } catch (error) {
    if (!controller.signal.aborted) showError((error as Error).message);
  } finally {
    finishGeneration(controller);
  }
}
function applyLoreCompletion(): void {
  if (!pendingLore.value) return;
  if (!draft.value) return;
  draft.value = mergeWorldCompletion(draft.value, { patch: pendingLore.value, notes: [], dropped: [] });
  pendingLore.value = null;
  activeSection.value = "lore";
  showSuccess("已采用世界观补全，保存后生效");
}
async function saveAndEnter(roleplay = false): Promise<void> {
  const source = draft.value;
  if (!source || !launchable.value?.ok) return;
  const saved = await saveDraft(source);
  if (!saved || draft.value !== source || dirty.value) return;
  const worldId = source.id;
  const timeline = roleplay ? roleplayTimelineId(worldId) : route.query.timeline ? mainTimelineId(worldId) : undefined;
  await router.push({ name: "game", params: { worldId }, query: { timeline } });
}

/** 最近一次生成的结果报告（逐条含丢弃原因与规范化说明） */
const genReport = ref<{ title: string; lines: string[]; dropped: string[]; notes: string[] } | null>(null);
const genConfig = ref<AiConfig | null>(null);
const genConfigError = ref<string | null>(null);

/** 生成初始队友：含个性提示词与初始关系，全部标记为 isCompanion（开局即入队） */
async function runGenerateCompanions(): Promise<void> {
  const source = draft.value;
  if (!source || generating.value) return;
  const controller = startGeneration("npcs");
  genReport.value = null;
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(source.id));
    if (controller.signal.aborted) return;
    const result = await generateCompanions({ world: source, config, count: companionCount.value, signal: controller.signal });
    if (controller.signal.aborted || draft.value !== source) return;
    source.npcs = [...(source.npcs ?? []), ...result.npcs];
    const nameOf = (locationId: string): string =>
      source.locations.find((l) => l.id === locationId)?.name ?? locationId;
    genReport.value = {
      title: `生成初始队友：${result.npcs.length} 人`,
      lines: result.npcs.map(
        (n) =>
          `${n.name}（${nameOf(n.locationId)} · 信任 ${n.initialRelationship?.trust ?? 0} · 好感 ${n.initialRelationship?.favorability ?? 0}）${n.personality ? `：${n.personality}` : ""}`,
      ),
      dropped: result.dropped,
      notes: result.notes,
    };
    if (result.npcs.length === 0) showError("AI 没有返回可用队友：请看下方丢弃原因后重试");
    else showSuccess(`已生成 ${result.npcs.length} 名初始队友（记得点「保存」）`);
  } catch (e) {
    if (!controller.signal.aborted) showError((e as Error).message);
  } finally {
    finishGeneration(controller);
  }
}

/** 生成地点：结果只是候选，作者审阅后自行保存 */
async function runGenerateLocations(): Promise<void> {
  const source = draft.value;
  if (!source || generating.value) return;
  const controller = startGeneration("locations");
  genReport.value = null;
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(source.id));
    if (controller.signal.aborted) return;
    const result = await generateLocations({ world: source, config, count: locationCount.value, signal: controller.signal });
    if (controller.signal.aborted || draft.value !== source) return;
    source.locations.push(...result.locations);
    source.connections.push(...result.connections);
    genReport.value = {
      title: `生成地点：采用 ${result.locations.length} 个、路线 ${result.connections.length} 条`,
      lines: result.locations.map((l) => `${l.name}（${l.id} · ${l.type} · 危险度 ${l.dangerLevel}${l.discoveredByDefault ? " · 开局起点" : ""}）`),
      dropped: result.dropped,
      notes: result.notes,
    };
    if (result.locations.length === 0) showError("AI 没有返回可用地点：请看下方丢弃原因后重试");
    else showSuccess(`已生成 ${result.locations.length} 个地点（记得点「保存」）`);
  } catch (e) {
    if (!controller.signal.aborted) showError((e as Error).message);
  } finally {
    finishGeneration(controller);
  }
}

/** 生成 NPC：必须落在已有地点上，因此建议先生成地点 */
async function runGenerateNpcs(): Promise<void> {
  const source = draft.value;
  if (!source || generating.value) return;
  const controller = startGeneration("npcs");
  genReport.value = null;
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(source.id));
    if (controller.signal.aborted) return;
    const result = await generateNpcs({ world: source, config, count: npcCount.value, signal: controller.signal });
    if (controller.signal.aborted || draft.value !== source) return;
    source.npcs = [...(source.npcs ?? []), ...result.npcs];
    const nameOf = (locationId: string): string =>
      source.locations.find((l) => l.id === locationId)?.name ?? locationId;
    genReport.value = {
      title: `生成 NPC：采用 ${result.npcs.length} 个`,
      lines: result.npcs.map((n) => `${n.name}（${n.id} · ${nameOf(n.locationId)} · Lv${n.level}）`),
      dropped: result.dropped,
      notes: result.notes,
    };
    if (result.npcs.length === 0) showError("AI 没有返回可用 NPC：请看下方丢弃原因后重试");
    else showSuccess(`已生成 ${result.npcs.length} 个 NPC（记得点「保存」）`);
  } catch (e) {
    if (!controller.signal.aborted) showError((e as Error).message);
  } finally {
    finishGeneration(controller);
  }
}

const validation = computed(() => (draft.value ? validateWorld(draft.value) : null));
const launchable = computed(() => (draft.value ? checkWorldLaunchable(draft.value) : null));

watch([() => route.params.worldId, () => route.query.template], async ([worldId, templateId], _previous, onCleanup) => {
  if (route.name !== "world-edit" && route.name !== "world-new") return;
  let current = true;
  onCleanup(() => { current = false; });
  generationController?.abort();
  generationController = null;
  generating.value = null;
  genReport.value = null;
  worldBrief.value = "";
  pendingLore.value = null;
  completionNotes.value = [];
  generationStage.value = "";
  genConfig.value = null;
  genConfigError.value = null;
  draft.value = null;
  savedDraft.value = "";

  try {
    await store.loadWorlds();
    if (!current) return;
    let initial: WorldDefinition;
    if (typeof worldId === "string") {
      const stored = store.getWorld(worldId);
      if (!stored) throw new Error("世界不存在或已被删除");
      initial = deepClone(stored);
    } else if (typeof templateId === "string") {
      initial = await store.createFromTemplate(templateId);
      if (current) showSuccess(`已从模板创建《${initial.name}》，请继续编辑`);
    } else {
      initial = await store.createBlank();
    }
    if (!current) return;
    draft.value = initial;
    savedDraft.value = JSON.stringify(initial);

    try {
      const config = await resolveGenerationConfig(initial.id);
      if (current) genConfig.value = config;
    } catch (error) {
      if (current) genConfigError.value = (error as Error).message;
    }
  } catch (error) {
    if (!current) return;
    showError((error as Error).message);
    await router.push("/");
  }
}, { immediate: true });

async function saveDraft(source: WorldDefinition): Promise<boolean> {
  const snapshot = deepClone(source);
  try {
    await store.saveWorld(snapshot);
    if (draft.value !== source) return false;
    source.updatedAt = snapshot.updatedAt;
    savedDraft.value = JSON.stringify(snapshot);
    return true;
  } catch (error) {
    if (draft.value === source) showError((error as Error).message);
    return false;
  }
}

async function save(): Promise<void> {
  if (draft.value && await saveDraft(draft.value)) showSuccess("世界已保存");
}

function exportJson(): void {
  if (!draft.value) return;
  const blob = new Blob([store.exportWorldJson(draft.value)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `worldloom-world-${draft.value.name}.json`;
  // 需挂载到 DOM 才能可靠触发下载；下载启动后再清理，避免被浏览器取消
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 2000);
}
</script>

<template>
  <div v-if="!draft" class="editor-loading empty-state">
    <p>正在加载世界…</p>
  </div>

  <div v-else class="editor">
    <header class="editor-bar panel">
      <button class="btn btn-ghost btn-icon" title="返回首页" @click="router.push('/')">
        <ArrowLeft :size="18" />
      </button>
      <div class="editor-title">
        <h2>{{ draft.name || "未命名世界" }}</h2>
        <span v-if="dirty" class="chip chip-warning">未保存</span>
        <span v-else class="chip chip-success">已保存</span>
      </div>
      <div class="editor-actions">
        <button class="btn" @click="exportJson"><Download :size="15" /> 导出 JSON</button>
        <button class="btn btn-primary" :disabled="generating !== null || (validation ? !validation.ok : false)" @click="save">
          <Save :size="15" /> 保存
        </button>
        <button class="btn" :disabled="generating !== null || !launchable?.ok || pendingLore !== null" @click="saveAndEnter(true)">
          <MessageCircle :size="15" /> 保存并进入纯角色扮演
        </button>
        <button class="btn btn-primary" :disabled="generating !== null || !launchable?.ok || pendingLore !== null" @click="saveAndEnter()">保存并进入世界</button>
      </div>
    </header>

    <div v-if="generating === 'lore'" class="creation-transition panel" role="status" aria-live="polite" aria-busy="true">
      <div class="creation-orbit" aria-hidden="true"><Sparkles :size="26" /></div>
      <div><strong>正在补全世界观</strong><p>{{ generationStage }}</p><span class="hint">完成后进入审阅，设定由你确认。不会替你选择剧情走向。</span></div>
      <button class="btn btn-sm" @click="generationController?.abort()">取消生成</button>
    </div>
    <div class="editor-body" :inert="generating !== null">
      <nav class="editor-nav panel" aria-label="编辑器分区">
        <button
          v-for="s in sections"
          :key="s.key"
          class="editor-nav-item"
          :class="{ active: activeSection === s.key }"
          @click="activeSection = s.key"
        >
          {{ s.label }}
          <span v-if="s.key === 'validate' && validation && !validation.ok" class="nav-badge">!</span>
        </button>
        <p class="hint nav-note">
          属性、技能、战斗规则、地点、NPC、势力、物品装备、任务、结局与周任务均支持可视化配置；模板已预置可直接开局的完整内容。
        </p>
      </nav>

      <section class="editor-main panel">
        <WorldBasicSection v-if="activeSection === 'basic'" v-model="draft" />
        <div v-else-if="activeSection === 'lore'" class="lore-workspace">
          <section class="lore-completion">
            <div><h3>补全你的世界观</h3><p class="hint">保留已写的事实，只补空白背景与剧情骨架。先审阅，再采用。</p></div>
            <label class="field"><span class="label">补充想法（可选）</span><textarea v-model="worldBrief" class="textarea" rows="2" placeholder="希望补充的历史、社会冲突，或不要出现的设定…" /></label>
            <button class="btn btn-primary" :disabled="generating !== null" @click="runCompleteLore"><Wand2 :size="15" /> {{ generating === 'lore' ? '补全中…' : 'AI 补全世界观' }}</button>
            <p v-if="genConfigError" class="hint">{{ genConfigError }} <RouterLink to="/settings/ai">配置 AI</RouterLink></p>
          </section>
          <section v-if="pendingLore" class="completion-preview panel" aria-label="世界观补全候选">
            <h3>补全候选 · 审阅后采用</h3>
            <p>{{ pendingLore.description }}</p>
            <dl><dt>时代与地理</dt><dd>{{ pendingLore.era }} · {{ pendingLore.geography }}</dd><dt>社会结构</dt><dd>{{ pendingLore.socialStructure }}</dd><dt>科技水平</dt><dd>{{ pendingLore.lore.techLevel }}</dd></dl>
            <h4>历史与世界规则</h4><ul><li v-for="fact in [...pendingLore.lore.history, ...pendingLore.lore.naturalLaws, ...pendingLore.lore.supernaturalRules]" :key="fact">{{ fact }}</li></ul>
            <template v-if="pendingLore.story"><h4>剧情骨架</h4><p>{{ pendingLore.story.premise }}</p><p>{{ pendingLore.story.centralConflict }}</p><ul><li v-for="fact in pendingLore.story.canon" :key="fact">{{ fact }}</li></ul><ol><li v-for="beat in pendingLore.story.milestones" :key="beat.id"><strong>{{ beat.title }}</strong>：{{ beat.situation }}</li></ol><p>{{ pendingLore.story.divergencePolicy }}</p></template>
            <p v-for="note in completionNotes" :key="note" class="hint">{{ note }}</p>
            <div class="editor-actions"><button class="btn btn-primary" @click="applyLoreCompletion">采用补全</button><button class="btn" @click="pendingLore = null">丢弃候选</button></div>
          </section>
          <WorldLoreSection v-model="draft" />
        </div>
        <WorldAttributesSection v-else-if="activeSection === 'attributes'" v-model="draft" />
        <WorldSkillsSection v-else-if="activeSection === 'skills'" v-model="draft" />
        <WorldCombatRulesSection v-else-if="activeSection === 'combat'" v-model="draft" />
        <WorldLocationsSection v-else-if="activeSection === 'locations'" v-model="draft" />
        <WorldNpcsSection v-else-if="activeSection === 'npcs'" v-model="draft" />
        <WorldFactionsSection v-else-if="activeSection === 'factions'" v-model="draft" />
        <WorldItemsSection v-else-if="activeSection === 'items'" v-model="draft" />
        <WorldQuestsSection v-else-if="activeSection === 'quests'" v-model="draft" />
        <WorldEndingsSection v-else-if="activeSection === 'endings'" v-model="draft" />
        <WorldWeeklyQuestsSection v-else-if="activeSection === 'weekly'" v-model="draft" />
        <WorldNarrativeSection v-else-if="activeSection === 'narrative'" v-model="draft" />

        <div v-else-if="activeSection === 'ai'" class="ai-gen">
          <section class="quick-world-link panel" aria-labelledby="quick-world-title">
            <div>
              <h3 id="quick-world-title" class="sub-title"><Wand2 :size="16" /> AI 快捷创建世界</h3>
              <p class="hint">在独立工作区从一句设定生成完整世界、世界专属玩家属性、地点、人物与任务，并预览后再保存。</p>
            </div>
            <RouterLink class="btn btn-primary" to="/worlds/generate"><Wand2 :size="14" /> 打开 AI 世界生成器</RouterLink>
          </section>

          <h3 class="sub-title"><Bot :size="16" /> 用 AI 按世界观生成内容</h3>
          <p class="hint">
            读取本世界的「世界观 / 地理 / 社会结构 / 科技与超自然规则」等文本，生成<strong>地点（含旅行路线）</strong>与
            <strong>NPC 名册</strong>。结果全部经本地校验后才加入草稿：id 唯一性与格式、名称与描述长度、类型白名单、
            危险度范围、连接必须指向已有地点（不产生孤立地点）、NPC 必须落在已有地点上——不合规的条目会被丢弃并列出原因。
            生成调用同样计入 AI 用量（token 面板可见）。
          </p>

          <div v-if="genConfigError" class="ai-warn">
            <AlertTriangle :size="15" />
            <span>{{ genConfigError }}</span>
            <RouterLink class="btn btn-sm" to="/settings/ai">去配置 AI</RouterLink>
          </div>
          <p v-else-if="genConfig" class="hint">
            使用配置：{{ genConfig.modelName }}（{{ genConfig.providerName }}）· 密钥存储：
            {{ genConfig.apiKeyStorage === "local" ? "本地 IndexedDB（明文）" : "仅本次会话内存" }}
          </p>

          <div class="ai-actions">
            <label class="field">
              <span class="label"><Layers :size="13" /> 地点数量（1-{{ MAX_LOCATION_COUNT }}）</span>
              <input v-model.number="locationCount" class="input" type="number" min="1" :max="MAX_LOCATION_COUNT" />
            </label>
            <button class="btn btn-primary" :disabled="generating !== null" @click="runGenerateLocations">
              <Sparkles :size="14" /> {{ generating === "locations" ? "生成中…" : "AI 生成地点" }}
            </button>
          </div>

          <div class="ai-actions">
            <label class="field">
              <span class="label"><Users :size="13" /> NPC 数量（1-{{ MAX_NPC_COUNT }}）</span>
              <input v-model.number="npcCount" class="input" type="number" min="1" :max="MAX_NPC_COUNT" />
            </label>
            <button class="btn btn-primary" :disabled="generating !== null || draft.locations.length === 0" @click="runGenerateNpcs">
              <Sparkles :size="14" /> {{ generating === "npcs" ? "生成中…" : "AI 生成 NPC" }}
            </button>
          </div>
          <div class="ai-actions">
            <label class="field">
              <span class="label"><Users :size="13" /> 初始队友（1-{{ MAX_NPC_COUNT }}）</span>
              <input v-model.number="companionCount" class="input" type="number" min="1" :max="MAX_NPC_COUNT" />
            </label>
            <button
              class="btn btn-primary"
              :disabled="generating !== null || draft.locations.length === 0"
              @click="runGenerateCompanions"
            >
              <Sparkles :size="14" /> {{ generating === "npcs" ? "生成中…" : "AI 生成初始队友" }}
            </button>
            <span class="hint">含个性提示词与初始关系（信任/敌意/尊重/好感），生成后开局即在队伍中</span>
          </div>
          <p v-if="draft.locations.length === 0" class="hint">先生成/添加地点，NPC 必须落在某个地点上。</p>

          <div v-if="genReport" class="ai-report" role="status">
            <strong>{{ genReport.title }}</strong>
            <ul>
              <li v-for="(line, i) in genReport.lines" :key="`ok-${i}`">{{ line }}</li>
            </ul>
            <template v-if="genReport.notes.length > 0">
              <p class="hint">规范化处理：</p>
              <ul class="warn-list">
                <li v-for="(note, i) in genReport.notes" :key="`note-${i}`">{{ note }}</li>
              </ul>
            </template>
            <template v-if="genReport.dropped.length > 0">
              <p class="hint">已丢弃（{{ genReport.dropped.length }}）：</p>
              <ul class="warn-list">
                <li v-for="(reason, i) in genReport.dropped" :key="`drop-${i}`">{{ reason }}</li>
              </ul>
            </template>
          </div>
        </div>

        <div v-else class="validate-panel">
          <div v-if="launchable?.ok" class="validate-ok">
            <CheckCircle2 :size="20" />
            <div>
              <strong>启动检查通过</strong>
              <p class="hint">可以保存并进入世界，创建角色开始冒险。</p>
            </div>
          </div>
          <template v-if="validation">
            <h3 v-if="validation.errors.length" class="validate-title error">
              <AlertTriangle :size="16" /> 错误（{{ validation.errors.length }}）
            </h3>
            <ul v-if="validation.errors.length" class="issue-list">
              <li v-for="(issue, i) in validation.errors" :key="i">
                <code>{{ issue.path }}</code> {{ issue.message }}
              </li>
            </ul>
            <h3 v-if="validation.warnings.length" class="validate-title warn">警告（{{ validation.warnings.length }}）</h3>
            <ul v-if="validation.warnings.length" class="issue-list warn">
              <li v-for="(issue, i) in validation.warnings" :key="i">
                <code>{{ issue.path }}</code> {{ issue.message }}
              </li>
            </ul>
            <p v-if="!validation.errors.length && !validation.warnings.length" class="hint">未发现问题。</p>
          </template>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.lore-workspace, .lore-completion, .completion-preview { display: grid; gap: var(--space-4); }
.completion-preview { padding: var(--space-4); border: 1px solid var(--accent); }
.completion-preview ul, .completion-preview ol { padding-left: var(--space-5); }
.creation-transition { display: flex; align-items: center; gap: var(--space-4); padding: var(--space-5); }
.creation-transition p { margin: var(--space-2) 0; }
.creation-orbit { display: grid; place-items: center; flex-shrink: 0; width: 64px; height: 64px; border: 1px solid currentColor; border-radius: 50%; color: var(--accent); animation: world-pulse 1.6s ease-in-out infinite; }
@keyframes world-pulse { 50% { transform: scale(1.08); opacity: .55; } }
@media (prefers-reduced-motion: reduce) { .creation-orbit { animation: none; } }
@media (max-width: 680px) {
  .creation-transition, .editor-bar, .editor-actions { flex-wrap: wrap; }
  .editor-bar > .editor-actions { flex-basis: 100%; }
}

.editor {
  max-width: var(--content-max);
  margin: 0 auto;
  padding: var(--space-5);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.editor-bar {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-4);
}

.editor-title {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex: 1;
  min-width: 0;
}

.editor-title h2 {
  font-size: var(--text-lg);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.editor-actions {
  display: flex;
  gap: var(--space-2);
}

.editor-body {
  display: grid;
  grid-template-columns: 200px 1fr;
  gap: var(--space-4);
  align-items: start;
}

.editor-nav {
  padding: var(--space-3);
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  position: sticky;
  top: calc(var(--topbar-h) + var(--space-4));
}

.editor-nav-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-2) var(--space-3);
  font: inherit;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: var(--radius-md);
  cursor: pointer;
  text-align: left;
  transition: all var(--transition-fast);
}

.editor-nav-item:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.editor-nav-item.active {
  color: var(--accent);
  background: var(--accent-dim);
}

.nav-badge {
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  font-size: var(--text-xs);
  color: var(--text-on-accent);
  background: var(--danger);
  border-radius: var(--radius-full);
}

.nav-note {
  margin-top: var(--space-3);
  padding: var(--space-2);
  border-top: 1px solid var(--border-subtle);
}

.editor-main {
  padding: var(--space-5);
  min-height: 480px;
}

.validate-panel {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.validate-ok {
  display: flex;
  gap: var(--space-3);
  align-items: flex-start;
  color: var(--success);
}

.validate-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
}

.validate-title.error {
  color: var(--danger);
}

.validate-title.warn {
  color: var(--warning);
}

.issue-list {
  margin: 0;
  padding-left: var(--space-5);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.issue-list code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent);
  margin-right: var(--space-2);
}

/* ---- AI 生成分区 ---- */
.ai-gen {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.sub-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-base);
  color: var(--text-secondary);
}

.quick-world {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  padding: var(--space-3);
  border: 1px solid var(--accent);
  border-radius: var(--radius-md, 8px);
}

.field-block {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.label {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.ai-actions {
  display: flex;
  align-items: flex-end;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.ai-actions .field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ai-actions .field .input {
  width: 120px;
}

.ai-warn {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
  padding: var(--space-3);
  border: 1px solid var(--warning, #b8860b);
  border-radius: var(--radius-md, 8px);
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.ai-report {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md, 8px);
  font-size: var(--text-sm);
}

.ai-report ul {
  margin: 0;
  padding-left: var(--space-5);
  color: var(--text-secondary);
}

.ai-report .warn-list {
  color: var(--text-muted);
}

@media (max-width: 860px) {
  .editor-body {
    grid-template-columns: 1fr;
  }

  .editor-nav {
    position: static;
    flex-direction: row;
    flex-wrap: wrap;
  }
}
</style>
