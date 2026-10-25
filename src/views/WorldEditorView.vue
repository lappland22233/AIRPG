<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { Save, Download, CheckCircle2, AlertTriangle, ArrowLeft } from "@lucide/vue";
import { Bot, Layers, ScrollText, Sparkles, Users, Wand2 } from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useToast } from "@/app/composables/useToast";
import { deepClone } from "@/utils/clone";
import { validateWorld, checkWorldLaunchable } from "@/modules/world";
import {
  DEFAULT_LOCATION_COUNT,
  DEFAULT_NPC_COUNT,
  DEFAULT_QUEST_COUNT,
  MAX_LOCATION_COUNT,
  MAX_NPC_COUNT,
  MAX_QUEST_COUNT,
  completeWorldLore,
  mergeWorldCompletion,
  generateCompanions,
  generateLocations,
  generateNpcs,
  generateWorldFromBrief,
  resolveGenerationConfig,
} from "@/modules/ai/world-gen-service";
import type { AiConfig } from "@/types/ai";
import type { WorldDefinition } from "@/types";
import WorldBasicSection from "@/components/world/WorldBasicSection.vue";
import WorldLoreSection from "@/components/world/WorldLoreSection.vue";
import WorldAttributesSection from "@/components/world/WorldAttributesSection.vue";
import WorldLocationsSection from "@/components/world/WorldLocationsSection.vue";
import WorldNpcsSection from "@/components/world/WorldNpcsSection.vue";
import WorldNarrativeSection from "@/components/world/WorldNarrativeSection.vue";

const route = useRoute();
const router = useRouter();
const store = useWorldStore();
const { showError, showSuccess } = useToast();

const sections = [
  { key: "basic", label: "基本" },
  { key: "lore", label: "世界观" },
  { key: "attributes", label: "属性" },
  { key: "locations", label: "地点与连接" },
  { key: "npcs", label: "NPC 名册" },
  { key: "ai", label: "AI 生成" },
  { key: "narrative", label: "叙事" },
  { key: "validate", label: "校验" },
] as const;

type SectionKey = (typeof sections)[number]["key"];

const activeSection = ref<SectionKey>("basic");
const draft = ref<WorldDefinition | null>(null);
const loaded = ref(false);
const dirty = ref(false);

// ---- AI 生成（快捷建世界 / 地点 / NPC）----
const locationCount = ref(DEFAULT_LOCATION_COUNT);
const npcCount = ref(DEFAULT_NPC_COUNT);
const questCount = ref(DEFAULT_QUEST_COUNT);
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

async function runCompleteLore(): Promise<void> {
  if (!draft.value) return;
  generating.value = "lore";
  generationStage.value = "梳理已有设定，补全世界观与剧情骨架";
  pendingLore.value = null;
  generationController = new AbortController();
  try {
    const base = deepClone(draft.value);
    const config = genConfig.value ?? (await resolveGenerationConfig(base.id));
    const result = await completeWorldLore({ world: base, brief: worldBrief.value, config, signal: generationController.signal });
    pendingLore.value = result.world;
    completionNotes.value = [...result.notes, ...result.dropped];
    generationStage.value = "补全候选已生成，请审阅后采用";
    showSuccess("世界观补全完成，请审阅候选稿");
  } catch (error) {
    showError((error as Error).message);
  } finally {
    generating.value = null;
    generationController = null;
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
async function saveAndEnter(): Promise<void> {
  if (!draft.value || !launchable.value?.ok) return;
  try {
    await store.saveWorld(draft.value);
    dirty.value = false;
    await router.push(`/game/${draft.value.id}`);
  } catch (error) { showError((error as Error).message); }
}

/** 覆盖确认：草稿已有内容时不直接覆盖，先让作者确认 */
const pendingQuickWorld = ref(false);
/** 快捷建世界的分步进度（4 步：设定 → 地点 → NPC → 任务） */
const quickSteps = ref<string[]>([]);
/** 最近一次生成的结果报告（逐条含丢弃原因与规范化说明） */
const genReport = ref<{ title: string; lines: string[]; dropped: string[]; notes: string[] } | null>(null);
const genConfig = ref<AiConfig | null>(null);
const genConfigError = ref<string | null>(null);

async function detectConfig(): Promise<void> {
  if (!draft.value) return;
  try {
    genConfig.value = await resolveGenerationConfig(draft.value.id);
    genConfigError.value = null;
  } catch (e) {
    genConfig.value = null;
    genConfigError.value = (e as Error).message;
  }
}

/** 草稿是否已有内容（决定快捷建世界是否需要二次确认） */
const draftHasContent = computed(() => {
  const d = draft.value;
  if (!d) return false;
  return (
    d.locations.length > 0 ||
    (d.npcs?.length ?? 0) > 0 ||
    d.quests.length > 0 ||
    d.description.trim().length > 0
  );
});

function requestQuickWorld(): void {
  if (!worldBrief.value.trim()) return;
  if (draftHasContent.value) {
    pendingQuickWorld.value = true;
    return;
  }
  void runQuickWorld();
}

/**
 * 快捷建世界：一段提示词 → 世界设定 → 地点与路线 → NPC 名册 → 任务。
 * 覆盖范围：基本资料与世界观（覆盖）、地点/NPC/任务（追加）；结果只落在编辑器草稿，保存后才生效。
 */
async function runQuickWorld(): Promise<void> {
  const d = draft.value;
  if (!d || !worldBrief.value.trim()) return;
  generating.value = "world";
  pendingQuickWorld.value = false;
  genReport.value = null;
  quickSteps.value = [];
  generationController = new AbortController();
  generationStage.value = "梳理世界观与剧情骨架";
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(d.id));
    const result = await generateWorldFromBrief({
      brief: worldBrief.value,
      base: deepClone(d),
      config,
      locationCount: locationCount.value,
      npcCount: npcCount.value,
      questCount: questCount.value,
      signal: generationController.signal,
      onProgress: (stage) => { generationStage.value = stage; },
    });
    quickSteps.value = result.steps;
    draft.value = result.world;
    genReport.value = {
      title: `一键生成完成：地点 ${result.world.locations.length} · NPC ${result.world.npcs?.length ?? 0} · 任务 ${result.world.quests.length}`,
      lines: result.steps,
      dropped: result.dropped,
      notes: result.notes,
    };
    showSuccess("AI 已生成世界草稿：请审阅「校验」分区后点「保存」");
  } catch (e) {
    showError((e as Error).message);
  } finally {
    generating.value = null;
  }
}

/** 生成初始队友：含个性提示词与初始关系，全部标记为 isCompanion（开局即入队） */
async function runGenerateCompanions(): Promise<void> {
  if (!draft.value) return;
  generating.value = "npcs";
  genReport.value = null;
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(draft.value.id));
    const result = await generateCompanions({ world: draft.value, config, count: companionCount.value });
    draft.value.npcs = [...(draft.value.npcs ?? []), ...result.npcs];
    const nameOf = (locationId: string): string =>
      draft.value!.locations.find((l) => l.id === locationId)?.name ?? locationId;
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
    showError((e as Error).message);
  } finally {
    generating.value = null;
  }
}

/** 生成地点：结果只是候选，作者审阅后自行保存 */
async function runGenerateLocations(): Promise<void> {
  if (!draft.value) return;
  generating.value = "locations";
  genReport.value = null;
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(draft.value.id));
    const result = await generateLocations({ world: draft.value, config, count: locationCount.value });
    draft.value.locations.push(...result.locations);
    draft.value.connections.push(...result.connections);
    genReport.value = {
      title: `生成地点：采用 ${result.locations.length} 个、路线 ${result.connections.length} 条`,
      lines: result.locations.map((l) => `${l.name}（${l.id} · ${l.type} · 危险度 ${l.dangerLevel}${l.discoveredByDefault ? " · 开局起点" : ""}）`),
      dropped: result.dropped,
      notes: result.notes,
    };
    if (result.locations.length === 0) showError("AI 没有返回可用地点：请看下方丢弃原因后重试");
    else showSuccess(`已生成 ${result.locations.length} 个地点（记得点「保存」）`);
  } catch (e) {
    showError((e as Error).message);
  } finally {
    generating.value = null;
  }
}

/** 生成 NPC：必须落在已有地点上，因此建议先生成地点 */
async function runGenerateNpcs(): Promise<void> {
  if (!draft.value) return;
  generating.value = "npcs";
  genReport.value = null;
  try {
    const config = genConfig.value ?? (await resolveGenerationConfig(draft.value.id));
    const result = await generateNpcs({ world: draft.value, config, count: npcCount.value });
    draft.value.npcs = [...(draft.value.npcs ?? []), ...result.npcs];
    const nameOf = (locationId: string): string =>
      draft.value!.locations.find((l) => l.id === locationId)?.name ?? locationId;
    genReport.value = {
      title: `生成 NPC：采用 ${result.npcs.length} 个`,
      lines: result.npcs.map((n) => `${n.name}（${n.id} · ${nameOf(n.locationId)} · Lv${n.level}）`),
      dropped: result.dropped,
      notes: result.notes,
    };
    if (result.npcs.length === 0) showError("AI 没有返回可用 NPC：请看下方丢弃原因后重试");
    else showSuccess(`已生成 ${result.npcs.length} 个 NPC（记得点「保存」）`);
  } catch (e) {
    showError((e as Error).message);
  } finally {
    generating.value = null;
  }
}

const validation = computed(() => (draft.value ? validateWorld(draft.value) : null));
const launchable = computed(() => (draft.value ? checkWorldLaunchable(draft.value) : null));

onMounted(async () => {
  await store.loadWorlds();
  const worldId = route.params.worldId as string | undefined;
  const templateId = route.query.template as string | undefined;

  if (worldId) {
    const world = store.getWorld(worldId);
    if (!world) {
      showError("世界不存在或已被删除");
      await router.push("/");
      return;
    }
    draft.value = deepClone(world);
  } else if (templateId) {
    try {
      const created = await store.createFromTemplate(templateId);
      draft.value = created;
      showSuccess(`已从模板创建《${created.name}》，请继续编辑`);
    } catch (e) {
      showError((e as Error).message);
      await router.push("/");
      return;
    }
  } else {
    try {
      draft.value = await store.createBlank();
    } catch (e) {
      showError((e as Error).message);
      await router.push("/");
      return;
    }
  }
  loaded.value = true;
  // AI 配置探测：没有配置时在「AI 生成」页给出可执行提示（而不是点了按钮才失败）
  await detectConfig();
});

watch(draft, () => {
  if (loaded.value) dirty.value = true;
}, { deep: true });

async function save(): Promise<void> {
  if (!draft.value) return;
  try {
    await store.saveWorld(draft.value);
    dirty.value = false;
    showSuccess("世界已保存");
  } catch (e) {
    showError((e as Error).message);
  }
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
        <button class="btn btn-primary" :disabled="generating !== null || !launchable?.ok || pendingLore !== null" @click="saveAndEnter">保存并进入世界</button>
      </div>
    </header>

    <div v-if="generating === 'world' || generating === 'lore'" class="creation-transition panel" role="status" aria-live="polite" aria-busy="true">
      <div class="creation-orbit" aria-hidden="true"><Sparkles :size="26" /></div>
      <div><strong>正在织就你的世界</strong><p>{{ generationStage }}</p><span class="hint">完成后进入审阅，设定由你确认。不会替你选择剧情走向。</span></div>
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
          物品、技能、势力、任务与结局的完整编辑将随阶段 2 引擎数据模型一同开放；模板已包含可直接游玩的初始内容。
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
        <WorldLocationsSection v-else-if="activeSection === 'locations'" v-model="draft" />
        <WorldNpcsSection v-else-if="activeSection === 'npcs'" v-model="draft" />
        <WorldNarrativeSection v-else-if="activeSection === 'narrative'" v-model="draft" />

        <div v-else-if="activeSection === 'ai'" class="ai-gen">
          <!-- 快捷建世界：一句话/一段设定 → 设定 → 地点 → NPC → 任务 -->
          <section class="quick-world" aria-labelledby="quick-world-title">
            <h3 id="quick-world-title" class="sub-title"><Wand2 :size="16" /> 快捷创建世界（一句话或一段设定）</h3>
            <p class="hint">
              把你想玩的世界写出来（一句话也行，整段世界观设定也行），AI 依次生成：
              <strong>世界设定与剧情骨架</strong>（名称/简介/时代/地理/社会结构/历史/科技/自然法则/超自然规则）→
              <strong>地点与路线</strong> → <strong>NPC 名册</strong> → <strong>任务链</strong>。
              结果只写进编辑器草稿，审阅后再点「保存」生效；生成调用计入 AI 用量。
            </p>
            <label class="field-block">
              <span class="label">世界设定提示词</span>
              <textarea
                v-model="worldBrief"
                class="textarea"
                rows="5"
                placeholder="例如：旧都市文明崩溃后第十七年，一名被遗弃的猫娘奴隶被主人公捡回，两人在废墟与荒野交界处靠捡拾、猎捕与互相依靠勉强活下去。中央城区仍由残余势力维持，边缘地带已彻底失序……"
              />
            </label>
            <div class="ai-actions">
              <label class="field">
                <span class="label"><Layers :size="13" /> 地点</span>
                <input v-model.number="locationCount" class="input" type="number" min="1" :max="MAX_LOCATION_COUNT" />
              </label>
              <label class="field">
                <span class="label"><Users :size="13" /> NPC</span>
                <input v-model.number="npcCount" class="input" type="number" min="1" :max="MAX_NPC_COUNT" />
              </label>
              <label class="field">
                <span class="label"><ScrollText :size="13" /> 任务</span>
                <input v-model.number="questCount" class="input" type="number" min="1" :max="MAX_QUEST_COUNT" />
              </label>
              <button
                class="btn btn-primary"
                :disabled="generating !== null || worldBrief.trim().length === 0"
                @click="requestQuickWorld"
              >
                <Wand2 :size="14" /> {{ generating === "world" ? "生成中…" : "AI 创建世界" }}
              </button>
            </div>
            <p v-if="generating === 'world'" class="hint" role="status">
              正在调用 AI（共 4 步：世界设定 → 地点 → NPC → 任务），每步都会写一条用量记录，请稍候…
            </p>
            <div v-if="pendingQuickWorld" class="ai-warn" role="alert">
              <AlertTriangle :size="15" />
              <span>
                当前草稿已有内容（地点 {{ draft.locations.length }} / NPC {{ draft.npcs?.length ?? 0 }} / 任务
                {{ draft.quests.length }}）：生成会<strong>覆盖</strong>基本资料与世界观，并<strong>追加</strong>地点、NPC 与任务。
              </span>
              <button class="btn btn-sm" @click="pendingQuickWorld = false">取消</button>
              <button class="btn btn-sm btn-primary" :disabled="generating !== null" @click="runQuickWorld">确认生成</button>
            </div>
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
@media (max-width: 680px) { .creation-transition { flex-wrap: wrap; } .editor-actions { flex-wrap: wrap; } }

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
