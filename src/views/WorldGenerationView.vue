<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useRouter, onBeforeRouteLeave } from "vue-router";
import { ArrowLeft, CheckCircle2, Layers, ScrollText, Sparkles, Users, Wand2, Package, Zap, Trophy, Compass } from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useToast } from "@/app/composables/useToast";
import { createEmptyWorld } from "@/modules/world/world-schema";
import {
  DEFAULT_LOCATION_COUNT,
  DEFAULT_NPC_COUNT,
  DEFAULT_QUEST_COUNT,
  DEFAULT_ITEM_COUNT,
  DEFAULT_SKILL_COUNT,
  DEFAULT_WEEKLY_QUEST_COUNT,
  MAX_LOCATION_COUNT,
  MAX_NPC_COUNT,
  MAX_QUEST_COUNT,
  generateWorldFromBrief,
  resolveGenerationConfig,
} from "@/modules/ai/world-gen-service";
import type { QuickWorldResult } from "@/modules/ai/world-gen-service";
import type { AiConfig } from "@/types/ai";

const router = useRouter();
const store = useWorldStore();
const { showError, showSuccess } = useToast();

const brief = ref("");
const locationCount = ref(DEFAULT_LOCATION_COUNT);
const npcCount = ref(DEFAULT_NPC_COUNT);
const questCount = ref(DEFAULT_QUEST_COUNT);
const itemCount = ref(DEFAULT_ITEM_COUNT);
const skillCount = ref(DEFAULT_SKILL_COUNT);
const includeEndings = ref(true);
const weeklyQuestCount = ref(DEFAULT_WEEKLY_QUEST_COUNT);
const aiConfig = ref<AiConfig | null>(null);
const configError = ref<string | null>(null);
const generating = ref(false);
const saving = ref(false);
const stageIndex = ref(0);
const candidate = ref<QuickWorldResult | null>(null);
let controller: AbortController | null = null;

const stages = [
  "世界设定与属性",
  "地点与旅行路线",
  "NPC 与初始关系",
  "特色物品与装备",
  "任务与目标引用",
  "技能库与初始特技",
  "剧情结局与判定条件",
  "周常轮替任务池",
];
const stageText = computed(() => stages[stageIndex.value] ?? stages[0]);
const world = computed(() => candidate.value?.world ?? null);

const isDirty = computed(() => {
  return generating.value || candidate.value !== null || brief.value.trim().length > 30;
});

function handleBeforeUnload(event: BeforeUnloadEvent): void {
  if (isDirty.value) {
    event.preventDefault();
    event.returnValue = "";
  }
}

onMounted(async () => {
  window.addEventListener("beforeunload", handleBeforeUnload);
  try {
    aiConfig.value = await resolveGenerationConfig();
  } catch (error) {
    configError.value = (error as Error).message;
  }
});

onBeforeUnmount(() => {
  window.removeEventListener("beforeunload", handleBeforeUnload);
  controller?.abort();
});

if (typeof onBeforeRouteLeave === "function") {
  onBeforeRouteLeave((_to, _from, next) => {
    if (isDirty.value) {
      const promptMsg = generating.value
        ? "AI 世界正在生成中，离开将中止生成且消耗的 Token 不可退回。确定离开吗？"
        : "已有生成的候选世界尚未保存，离开将丢失当前设定。确定离开吗？";
      if (window.confirm(promptMsg)) {
        controller?.abort();
        next();
      } else {
        next(false);
      }
    } else {
      next();
    }
  });
}

async function startGeneration(): Promise<void> {
  if (!brief.value.trim() || generating.value) return;
  generating.value = true;
  stageIndex.value = 0;
  controller = new AbortController();
  try {
    const config = aiConfig.value ?? await resolveGenerationConfig();
    aiConfig.value = config;
    const result = await generateWorldFromBrief({
      brief: brief.value,
      base: createEmptyWorld("新世界草稿"),
      config,
      locationCount: locationCount.value,
      npcCount: npcCount.value,
      questCount: questCount.value,
      itemCount: itemCount.value,
      skillCount: skillCount.value,
      includeEndings: includeEndings.value,
      weeklyQuestCount: weeklyQuestCount.value,
      signal: controller.signal,
      onProgress: (stage) => {
        if (stage.includes("地点")) stageIndex.value = 1;
        else if (stage.includes("NPC") || stage.includes("人物")) stageIndex.value = 2;
        else if (stage.includes("物品") || stage.includes("装备")) stageIndex.value = 3;
        else if (stage.includes("任务") && !stage.includes("周常")) stageIndex.value = 4;
        else if (stage.includes("技能") || stage.includes("特技")) stageIndex.value = 5;
        else if (stage.includes("结局") || stage.includes("判定")) stageIndex.value = 6;
        else if (stage.includes("周常")) stageIndex.value = 7;
        else stageIndex.value = 0;
      },
    });
    // Even if a provider completes concurrently with cancellation, retain the
    // previously reviewed draft rather than replacing it with a cancelled run.
    if (controller.signal.aborted) return;
    candidate.value = result;
    stageIndex.value = stages.length - 1;
    showSuccess("世界草稿已生成，可以检查属性与内容后保存");
  } catch (error) {
    if (!controller?.signal.aborted) showError((error as Error).message);
  } finally {
    generating.value = false;
    controller = null;
  }
}

function cancelGeneration(): void {
  controller?.abort();
}

async function saveAndEdit(): Promise<void> {
  if (!world.value || saving.value) return;
  saving.value = true;
  try {
    await store.saveWorld(world.value);
    showSuccess(`已保存《${world.value.name}》，正在打开编辑器`);
    await router.push(`/worlds/${world.value.id}/edit`);
  } catch (error) {
    showError((error as Error).message);
  } finally {
    saving.value = false;
  }
}

function clearCandidate(): void {
  candidate.value = null;
}
</script>

<template>
  <div class="world-generation-page">
    <header class="generation-topbar">
      <button class="btn btn-ghost btn-icon" aria-label="返回世界列表" @click="router.push('/')"><ArrowLeft :size="18" /></button>
      <div>
        <span class="eyebrow">WORLDLOOM · WORLD FORGE</span>
        <h1>AI 快捷创建世界</h1>
      </div>
      <span class="generation-status" :class="{ ready: aiConfig && !configError }">
        <span class="status-dot" /> {{ configError ? "AI 未配置" : aiConfig ? `${aiConfig.providerName} · ${aiConfig.modelName}` : "检查 AI 配置…" }}
      </span>
    </header>

    <main class="generator-grid" :class="{ 'has-result': !!world }">
      <section class="prompt-card panel">
        <div class="card-heading">
          <div><span class="eyebrow">01 · 设定起点</span><h2>你想进入怎样的世界？</h2></div>
          <span class="step-chip">世界由你的描述出发</span>
        </div>
        <label class="field-block">
          <span class="label">世界设定</span>
          <textarea
            v-model="brief"
            class="textarea world-brief"
            maxlength="12000"
            placeholder="写下时代、处境、冲突，或只写一句最想玩的设定。比如：文明崩溃后的第十七年，拾荒者在旧城边缘救下一个失去记忆的人；残存势力争夺净水设备，夜间的湿地则藏着未知危险……"
          />
          <span class="hint field-footnote">无需先写完整设定，AI 会补齐历史、地理、社会结构、世界规则和剧情局势；玩家的选择保持开放。</span>
        </label>

        <div class="generation-options">
          <label class="field"><span class="label"><Layers :size="13" /> 地点</span><input v-model.number="locationCount" class="input" type="number" min="1" :max="MAX_LOCATION_COUNT" /></label>
          <label class="field"><span class="label"><Users :size="13" /> NPC</span><input v-model.number="npcCount" class="input" type="number" min="1" :max="MAX_NPC_COUNT" /></label>
          <label class="field"><span class="label"><ScrollText :size="13" /> 任务</span><input v-model.number="questCount" class="input" type="number" min="1" :max="MAX_QUEST_COUNT" /></label>
        </div>

        <div v-if="configError" class="config-warning" role="alert">
          <span>{{ configError }}</span><RouterLink class="btn btn-sm" to="/settings/ai">配置 AI 服务</RouterLink>
        </div>
        <p v-else-if="aiConfig" class="config-note hint">使用 {{ aiConfig.providerName }} / {{ aiConfig.modelName }} · 生成过程按四个阶段计入 token 用量</p>

        <div class="prompt-actions">
          <button class="btn btn-primary generate-button" :disabled="!brief.trim() || !aiConfig || generating" @click="startGeneration">
            <Wand2 :size="16" /> {{ world ? "重新生成世界" : "生成可玩的世界" }}
          </button>
          <span class="hint">生成后先预览，点保存才会加入世界列表。</span>
        </div>
      </section>

      <section v-if="world" class="result-card panel" aria-label="世界生成预览">
        <div class="result-heading">
          <div><span class="eyebrow">02 · 草稿预览</span><h2>{{ world.name }}</h2></div>
          <span class="chip chip-success">待你审阅</span>
        </div>
        <p class="result-description">{{ world.description }}</p>
        <dl class="world-facts">
          <div><dt>时代</dt><dd>{{ world.era }}</dd></div>
          <div><dt>地理</dt><dd>{{ world.geography }}</dd></div>
          <div><dt>社会</dt><dd>{{ world.socialStructure }}</dd></div>
        </dl>
        <div class="result-counts">
          <span><Layers :size="14" /> {{ world.locations.length }} 个地点</span>
          <span><Users :size="14" /> {{ world.npcs?.length ?? 0 }} 名人物</span>
          <span><Package :size="14" /> {{ world.items.length }} 件物品</span>
          <span><ScrollText :size="14" /> {{ world.quests.length }} 条任务</span>
          <span><Zap :size="14" /> {{ world.skills.length }} 个技能</span>
          <span><Trophy :size="14" /> {{ world.endings.length }} 个结局</span>
          <span><Compass :size="14" /> {{ world.weeklyQuestPool?.length ?? 0 }} 条周常</span>
        </div>
        <section class="attribute-preview">
          <h3><Sparkles :size="15" /> 世界专属玩家属性</h3>
          <div class="attribute-list">
            <div v-for="attribute in world.attributeDefinitions" :key="attribute.id" class="attribute-row">
              <strong>{{ attribute.name }}</strong>
              <span class="attribute-scale">{{ attribute.min }}–{{ attribute.max }} <small>开局 {{ attribute.defaultValue }}</small></span>
              <span class="hint">{{ attribute.description }}</span>
            </div>
          </div>
        </section>
        <section v-if="world.story" class="story-preview">
          <h3>剧情局势</h3><p>{{ world.story.premise }}</p><p class="hint">{{ world.story.centralConflict }}</p>
        </section>
        <div class="generation-report">
          <p v-for="line in candidate?.steps" :key="line"><CheckCircle2 :size="14" /> {{ line }}</p>
          <p v-for="note in candidate?.notes" :key="note" class="hint">{{ note }}</p>
          <p v-for="reason in candidate?.dropped" :key="reason" class="hint">检查说明：{{ reason }}</p>
        </div>
        <footer class="result-actions">
          <button class="btn" @click="clearCandidate">继续修改设定</button>
          <button class="btn btn-primary" :disabled="saving" @click="saveAndEdit">{{ saving ? "保存中…" : "保存并编辑世界" }}</button>
        </footer>
      </section>

      <aside v-else class="forge-guide panel" aria-label="生成内容说明">
        <div class="guide-art" aria-hidden="true"><span class="guide-orbit orbit-one" /><span class="guide-orbit orbit-two" /><span class="guide-core"><Sparkles :size="28" /></span><i class="guide-star star-one" /><i class="guide-star star-two" /><i class="guide-star star-three" /></div>
        <span class="eyebrow">FROM PREMISE TO PLAYABLE WORLD</span>
        <h2>设定、角色与数值，在同一条世界逻辑里生长</h2>
        <p class="hint">生成的玩家属性会参考科技、魔法、社会规则和生存压力定名与定标；核心规则锚点保持兼容，另可加入世界特有的能力。</p>
        <ol class="forge-list">
          <li><span>01</span><div><strong>世界观与属性</strong><small>历史、法则、剧情骨架与玩家初始数值</small></div></li>
          <li><span>02</span><div><strong>地点与路线</strong><small>相互连接，可供探索的起点</small></div></li>
          <li><span>03</span><div><strong>人物关系</strong><small>符合社会处境的 NPC 名册</small></div></li>
          <li><span>04</span><div><strong>特色物品装备</strong><small>武器、防具与消耗品</small></div></li>
          <li><span>05</span><div><strong>任务体系</strong><small>对应真实地点与物品的目标引用</small></div></li>
          <li><span>06</span><div><strong>技能库</strong><small>世界主动技能与初始技能</small></div></li>
          <li><span>07</span><div><strong>结局与判定</strong><small>多走向终局与达成规则</small></div></li>
          <li><span>08</span><div><strong>周常任务池</strong><small>轮替候选周常委托</small></div></li>
        </ol>
      </aside>
    </main>

    <Transition name="forge-wait">
      <div v-if="generating" class="generation-overlay" role="status" aria-live="polite" aria-busy="true">
        <div class="wait-panel panel">
          <div class="wait-animation" aria-hidden="true"><span class="wait-ring ring-a" /><span class="wait-ring ring-b" /><span class="wait-globe"><Sparkles :size="25" /></span><i class="wait-particle particle-a" /><i class="wait-particle particle-b" /><i class="wait-particle particle-c" /></div>
          <span class="eyebrow">WORLD FORGE · {{ String(stageIndex + 1).padStart(2, "0") }} / 08</span>
          <h2>正在生成：{{ stageText }}</h2>
          <p>正在按你的设定补全世界。八个阶段依次校验世界观、地点、人物、物品、任务、技能、结局与周常池，完成后会显示可审阅的完整草稿。</p>
          <ol class="wait-steps">
            <li v-for="(step, index) in stages" :key="step" :class="{ done: index < stageIndex, current: index === stageIndex }"><span>{{ index < stageIndex ? "✓" : `0${index + 1}` }}</span>{{ step }}</li>
          </ol>
          <button class="btn btn-sm" @click="cancelGeneration">取消生成</button>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.world-generation-page { width: min(1240px, 100%); min-height: calc(100dvh - var(--topbar-h) - var(--statusbar-h) - var(--space-8)); margin: 0 auto; padding: var(--space-5); position: relative; display: flex; flex-direction: column; gap: var(--space-5); }
.generation-topbar { display: flex; align-items: center; gap: var(--space-4); min-height: 58px; }
.generation-topbar h1 { font-size: var(--text-xl); margin-top: 2px; }
.eyebrow { display: block; color: var(--text-muted); font-size: 10px; font-weight: 700; letter-spacing: .14em; }
.generation-status { margin-left: auto; display: flex; align-items: center; gap: 8px; color: var(--text-muted); font-size: var(--text-xs); }
.status-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--warning); box-shadow: 0 0 12px currentColor; }
.generation-status.ready .status-dot { background: var(--success); }
.generator-grid { display: grid; grid-template-columns: minmax(0, 1.08fr) minmax(320px, .92fr); align-items: stretch; gap: var(--space-5); flex: 1; min-height: 0; }
.generator-grid.has-result { grid-template-columns: minmax(330px, .78fr) minmax(0, 1.22fr); align-items: start; }
.prompt-card, .result-card, .forge-guide { padding: clamp(18px, 3vw, 30px); min-width: 0; }
.prompt-card { display: flex; flex-direction: column; gap: var(--space-5); }
.card-heading, .result-heading { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.card-heading h2, .result-heading h2 { margin-top: 5px; font-size: var(--text-2xl); }
.step-chip { border: 1px solid var(--border-subtle); border-radius: var(--radius-full); padding: 5px 10px; color: var(--text-muted); font-size: var(--text-xs); white-space: nowrap; }
.field-block { display: grid; gap: var(--space-2); }
.world-brief { min-height: 245px; resize: vertical; line-height: 1.8; }
.field-footnote { display: block; margin: 0; }
.generation-options { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-3); }
.generation-options .field { display: grid; gap: 6px; }
.generation-options .input { width: 100%; }
.config-note { margin: 0; }
.config-warning { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3); color: var(--warning); background: var(--warning-dim); border-radius: var(--radius-md); font-size: var(--text-sm); }
.prompt-actions { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; margin-top: auto; }
.generate-button { min-height: 46px; padding: 0 20px; }
.forge-guide { position: relative; overflow: hidden; display: flex; flex-direction: column; align-items: flex-start; justify-content: center; }
.forge-guide::before { content: ""; position: absolute; inset: 0 0 auto; height: 210px; background: radial-gradient(ellipse at 50% 0%, var(--accent-glow), transparent 68%); pointer-events: none; }
.guide-art { position: relative; width: 176px; height: 176px; align-self: center; margin: 0 auto var(--space-6); display: grid; place-items: center; }
.guide-orbit { position: absolute; width: 145px; height: 145px; border: 1px solid var(--border-accent); border-radius: 50%; transform: rotateX(65deg) rotate(-22deg); }
.orbit-two { width: 112px; height: 170px; transform: rotateX(68deg) rotate(55deg); border-color: var(--border-subtle); }
.guide-core { display: grid; place-items: center; width: 72px; height: 72px; border: 1px solid var(--border-accent); border-radius: 50%; color: var(--accent); background: var(--bg-inset); box-shadow: 0 0 44px var(--accent-glow); }
.guide-star, .wait-particle { position: absolute; width: 5px; height: 5px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 12px var(--accent); }
.star-one { top: 24px; left: 40px; }.star-two { right: 22px; top: 75px; }.star-three { bottom: 25px; left: 50px; }
.forge-guide > h2 { max-width: 410px; margin: 12px 0; font-size: var(--text-2xl); }
.forge-list { display: grid; gap: var(--space-3); padding: 0; margin: var(--space-5) 0 0; list-style: none; width: 100%; }
.forge-list li { display: flex; align-items: center; gap: var(--space-3); padding: var(--space-2) 0; border-top: 1px solid var(--border-subtle); }
.forge-list li > span { color: var(--accent); font: 12px var(--font-mono); }
.forge-list div { display: grid; gap: 2px; }.forge-list small { color: var(--text-muted); }
.result-card { display: flex; flex-direction: column; gap: var(--space-4); max-height: calc(100dvh - var(--topbar-h) - var(--statusbar-h) - 112px); overflow: auto; }
.result-description { font-size: var(--text-lg); line-height: 1.75; margin: 0; }
.world-facts { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-2) var(--space-4); margin: 0; }
.world-facts > div { min-width: 0; }.world-facts > div:first-child { grid-column: 1 / -1; }
.world-facts dt { color: var(--text-muted); font-size: var(--text-xs); }.world-facts dd { margin: 2px 0 0; font-size: var(--text-sm); }
.result-counts { display: flex; flex-wrap: wrap; gap: var(--space-2); color: var(--text-secondary); font-size: var(--text-xs); }
.result-counts span { display: inline-flex; align-items: center; gap: 5px; padding: 5px 8px; background: var(--bg-inset); border-radius: var(--radius-sm); }
.attribute-preview, .story-preview { padding-top: var(--space-3); border-top: 1px solid var(--border-subtle); }
.attribute-preview h3, .story-preview h3 { display: flex; align-items: center; gap: 6px; margin-bottom: var(--space-2); font-size: var(--text-sm); }
.attribute-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-2); }
.attribute-row { display: grid; grid-template-columns: 1fr auto; align-items: baseline; gap: 4px 8px; padding: var(--space-2); background: var(--bg-inset); border-radius: var(--radius-sm); min-width: 0; }
.attribute-row > strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-sm); }
.attribute-scale { font: 11px var(--font-mono); color: var(--accent); white-space: nowrap; }.attribute-scale small { color: var(--text-muted); font-family: var(--font-sans); }
.attribute-row .hint { grid-column: 1 / -1; margin: 0; font-size: 11px; line-height: 1.5; }
.story-preview p { margin: 0 0 var(--space-2); font-size: var(--text-sm); }
.generation-report { display: grid; gap: 5px; padding-top: var(--space-2); border-top: 1px solid var(--border-subtle); font-size: var(--text-xs); }
.generation-report p { display: flex; align-items: flex-start; gap: 6px; margin: 0; }.generation-report p:first-child { color: var(--success); }
.result-actions { display: flex; justify-content: flex-end; gap: var(--space-2); position: sticky; bottom: -1px; padding-top: var(--space-3); background: var(--bg-raised); }
.generation-overlay { position: fixed; z-index: calc(var(--z-modal) - 1); inset: var(--topbar-h) 0 var(--statusbar-h); display: grid; place-items: center; padding: var(--space-5); background: rgb(9 13 11 / 78%); backdrop-filter: blur(14px); }
.wait-panel { width: min(520px, 100%); display: flex; flex-direction: column; align-items: center; padding: clamp(24px, 5vw, 48px); text-align: center; }
.wait-animation { position: relative; width: 160px; height: 160px; margin-bottom: var(--space-5); display: grid; place-items: center; }
.wait-ring { position: absolute; width: 136px; height: 136px; border: 1px solid var(--border-accent); border-radius: 50%; animation: orbit-spin 8s linear infinite; }
.ring-a { border-style: dashed; transform: rotateX(68deg) rotateZ(16deg); }.ring-b { width: 105px; height: 151px; border-color: var(--border-subtle); transform: rotateX(66deg) rotateZ(-38deg); animation-direction: reverse; animation-duration: 11s; }
.wait-globe { z-index: 1; display: grid; place-items: center; width: 68px; height: 68px; color: var(--accent); border: 1px solid var(--border-accent); border-radius: 50%; background: radial-gradient(circle at 38% 28%, var(--accent-glow), var(--bg-inset) 72%); box-shadow: 0 0 40px var(--accent-glow); animation: globe-breathe 2s ease-in-out infinite; }
.particle-a { top: 20px; right: 30px; animation: particle-pulse 1.3s ease-in-out infinite; }.particle-b { left: 18px; top: 76px; animation: particle-pulse 1.7s .2s ease-in-out infinite; }.particle-c { bottom: 15px; right: 50px; animation: particle-pulse 1.5s .4s ease-in-out infinite; }
.wait-panel h2 { margin: 8px 0; font-size: var(--text-xl); }.wait-panel > p { max-width: 400px; color: var(--text-secondary); font-size: var(--text-sm); }
.wait-steps { display: grid; grid-template-columns: repeat(4, 1fr); width: 100%; gap: 6px; padding: 0; margin: var(--space-4) 0 var(--space-5); list-style: none; }
.wait-steps li { display: flex; flex-direction: column; align-items: center; gap: 6px; color: var(--text-muted); font-size: 10px; }.wait-steps li span { display: grid; place-items: center; width: 25px; height: 25px; border: 1px solid var(--border-subtle); border-radius: 50%; font: 10px var(--font-mono); }
.wait-steps li.done { color: var(--success); }.wait-steps li.done span { border-color: var(--success); }.wait-steps li.current { color: var(--accent); }.wait-steps li.current span { border-color: var(--accent); box-shadow: 0 0 14px var(--accent-glow); }
@keyframes orbit-spin { to { rotate: 360deg; } }@keyframes globe-breathe { 50% { transform: scale(1.06); box-shadow: 0 0 55px var(--accent-glow); } }@keyframes particle-pulse { 50% { transform: scale(.5); opacity: .4; } }
.forge-wait-enter-active, .forge-wait-leave-active { transition: opacity var(--transition-base); }.forge-wait-enter-from, .forge-wait-leave-to { opacity: 0; }
@media (max-width: 900px) { .world-generation-page { padding: var(--space-4); }.generator-grid, .generator-grid.has-result { grid-template-columns: 1fr; }.forge-guide { min-height: 380px; }.result-card { max-height: none; } }
@media (max-width: 560px) { .generation-topbar { gap: var(--space-2); }.generation-topbar h1 { font-size: var(--text-lg); }.generation-status { max-width: 130px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px; }.generation-options { gap: var(--space-2); }.generation-options .label { font-size: 11px; }.card-heading, .result-heading { align-items: flex-start; flex-direction: column; }.step-chip { display: none; }.world-brief { min-height: 190px; }.attribute-list { grid-template-columns: 1fr; }.wait-steps li { font-size: 9px; }.result-actions { flex-wrap: wrap; }.generation-overlay { inset: var(--topbar-h) 0 0; padding: 12px; } }
@media (prefers-reduced-motion: reduce) { .wait-ring, .wait-globe, .wait-particle { animation: none; } }
</style>
