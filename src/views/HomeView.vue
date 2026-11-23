<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import {
  Globe,
  Plus,
  Upload,
  Pencil,
  Copy,
  Trash2,
  Download,
  Play,
  MessageCircle,
  MapPin,
  ScrollText,
  Package,
  Sparkles,
  Wand2,
} from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useToast } from "@/app/composables/useToast";
import { roleplayTimelineId } from "@/db/repositories/timelines-repository";
import { listTemplates } from "@/modules/world";
import type { WorldDefinition, WorldStyle } from "@/types";
import PageHeader from "@/components/common/PageHeader.vue";

const store = useWorldStore();
const { showError, showSuccess } = useToast();
const router = useRouter();
const availableTemplates = computed(() => listTemplates());
const fileInput = ref<HTMLInputElement | null>(null);
const pendingDelete = ref<WorldDefinition | null>(null);
const cascadeDelete = ref(true);

const styleLabels: Record<WorldStyle, string> = {
  fantasy: "奇幻",
  sci_fi: "科幻",
  modern: "现代",
  post_apocalyptic: "末日",
  mystery: "悬疑",
  cthulhu: "克苏鲁",
  custom: "自定义",
};

function styleGradient(style: WorldStyle): string {
  switch (style) {
    case "fantasy":
      return "linear-gradient(135deg, #3d2b1a 0%, #1d242f 60%)";
    case "sci_fi":
      return "linear-gradient(135deg, #14263d 0%, #1d242f 60%)";
    case "modern":
      return "linear-gradient(135deg, #22303a 0%, #1d242f 60%)";
    case "post_apocalyptic":
      return "linear-gradient(135deg, #33241c 0%, #151a22 60%)";
    case "mystery":
      return "linear-gradient(135deg, #241f33 0%, #151a22 60%)";
    case "cthulhu":
      return "linear-gradient(135deg, #12302b 0%, #10151c 60%)";
    default:
      return "linear-gradient(135deg, #2b3446 0%, #151a22 60%)";
  }
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const worlds = computed(() => store.worlds);

onMounted(() => {
  void store.loadWorlds();
});

async function createFromTemplate(templateId: string): Promise<void> {
  try {
    const world = await store.createFromTemplate(templateId);
    showSuccess(`已从模板创建《${world.name}》`);
    await router.push(`/worlds/${world.id}/edit`);
  } catch (e) {
    showError((e as Error).message);
  }
}

async function createBlank(): Promise<void> {
  try {
    const world = await store.createBlank();
    await router.push(`/worlds/${world.id}/edit`);
  } catch (e) {
    showError((e as Error).message);
  }
}

function triggerImport(): void {
  fileInput.value?.click();
}

async function onFileSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    const { count, warnings } = await store.importWorldJson(text);
    showSuccess(`已导入世界${count > 1 ? `（${count} 个）` : ""}${warnings.length ? `（${warnings.join("；")}）` : ""}`);
  } catch (e) {
    showError(`导入失败：${(e as Error).message}`);
  }
}

function exportWorld(world: WorldDefinition): void {
  const blob = new Blob([store.exportWorldJson(world)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `worldloom-world-${world.name}-${world.id.slice(0, 8)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showSuccess("世界 JSON 已导出");
}

async function duplicate(id: string): Promise<void> {
  try {
    const copy = await store.duplicateWorld(id);
    showSuccess(`已复制为《${copy.name}》`);
  } catch (e) {
    showError((e as Error).message);
  }
}

async function confirmDelete(): Promise<void> {
  const world = pendingDelete.value;
  pendingDelete.value = null;
  if (!world) return;
  try {
    await store.deleteWorld(world.id, cascadeDelete.value);
    showSuccess(`已删除《${world.name}》`);
  } catch (e) {
    showError((e as Error).message);
  }
}
</script>

<template>
  <div class="home">
    <section class="hero panel">
      <PageHeader
        class="hero-text"
        eyebrow="WORLDLOOM · INTERACTIVE WORLDS"
        title="开启一段属于你的冒险"
        description="自定义世界观、规则与角色，由确定性规则引擎守护事实，AI 演绎叙事，本地存档跨越数千回合。"
      />
      <div class="hero-actions">
        <button class="btn btn-primary" @click="router.push('/worlds/generate')">
          <Wand2 :size="16" /> AI 快捷建世界
        </button>
        <button class="btn btn-primary" @click="createBlank">
          <Plus :size="16" /> 自由创建世界
        </button>
        <button class="btn" @click="triggerImport">
          <Upload :size="16" /> 导入世界 JSON
        </button>
        <input ref="fileInput" type="file" accept="application/json,.json" class="sr-only" @change="onFileSelected" />
      </div>
    </section>

    <section class="section">
      <h2 class="section-title"><Sparkles :size="18" /> 从模板创建</h2>
      <div class="template-grid">
        <article v-for="tpl in availableTemplates" :key="tpl.id" class="template-card panel">
          <div class="template-cover" :style="{ background: styleGradient(tpl.style as WorldStyle) }">
            <span class="chip chip-accent">{{ styleLabels[tpl.style as WorldStyle] ?? tpl.style }}</span>
          </div>
          <div class="template-body">
            <h3>{{ tpl.name }}</h3>
            <p class="hint">{{ tpl.summary }}</p>
            <button class="btn btn-primary btn-sm" @click="createFromTemplate(tpl.id)">使用此模板</button>
          </div>
        </article>
      </div>
    </section>

    <section class="section">
      <h2 class="section-title"><Globe :size="18" /> 我的世界</h2>

      <div v-if="store.loading" class="empty-state">正在读取本地存档…</div>
      <div v-else-if="worlds.length === 0" class="empty-state panel">
        <Globe :size="40" />
        <p>还没有任何世界。</p>
        <p class="hint">从上方模板开始，或自由创建一个世界。</p>
      </div>

      <div v-else class="world-grid">
        <article v-for="world in worlds" :key="world.id" class="world-card panel">
          <div class="world-cover" :style="{ background: styleGradient(world.style) }">
            <span class="chip chip-accent">{{ styleLabels[world.style] ?? world.style }}</span>
            <span class="world-name">{{ world.name }}</span>
          </div>
          <div class="world-body">
            <p class="world-desc">{{ world.description || "（暂无简介）" }}</p>
            <div class="world-stats">
              <span><MapPin :size="13" /> {{ world.locations.length }} 地点</span>
              <span><ScrollText :size="13" /> {{ world.quests.length }} 任务</span>
              <span><Package :size="13" /> {{ world.items.length }} 物品</span>
            </div>
            <p class="hint">更新于 {{ formatTime(world.updatedAt) }}</p>
            <div class="world-actions">
              <button class="btn btn-primary btn-sm" @click="router.push(`/game/${world.id}`)">
                <Play :size="14" /> 继续冒险
              </button>
              <RouterLink class="btn btn-sm" :to="{ name: 'game', params: { worldId: world.id }, query: { timeline: roleplayTimelineId(world.id) } }">
                <MessageCircle :size="14" /> 纯角色扮演
              </RouterLink>
              <button class="btn btn-sm" @click="router.push(`/worlds/${world.id}/edit`)">
                <Pencil :size="14" /> 编辑
              </button>
              <button class="btn btn-sm btn-icon" title="导出 JSON" @click="exportWorld(world)">
                <Download :size="14" />
              </button>
              <button class="btn btn-sm btn-icon" title="复制" @click="duplicate(world.id)">
                <Copy :size="14" />
              </button>
              <button class="btn btn-sm btn-icon btn-danger" title="删除" @click="pendingDelete = world">
                <Trash2 :size="14" />
              </button>
            </div>
          </div>
        </article>
      </div>
    </section>

    <!-- 删除确认 -->
    <transition name="fade">
      <div v-if="pendingDelete" class="modal-mask" @click.self="pendingDelete = null">
        <div class="modal panel" role="dialog" aria-modal="true">
          <h3>删除世界</h3>
          <p>确定删除《{{ pendingDelete.name }}》？此操作将移除该世界的本地定义，且无法通过引擎恢复（请先行导出 JSON 备份）。</p>
          <label style="margin: var(--space-3) 0; display: flex; align-items: center; gap: var(--space-2); cursor: pointer; font-size: var(--text-sm);">
            <input v-model="cascadeDelete" type="checkbox" />
            <span>彻底级联清除本世界的所有时间线、存档快照、事件链与向量记忆</span>
          </label>
          <div class="modal-actions">
            <button class="btn" @click="pendingDelete = null">取消</button>
            <button class="btn btn-danger" @click="confirmDelete">确认删除</button>
          </div>
        </div>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.home {
  max-width: var(--content-max);
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-8);
}

.hero {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-6);
  padding: var(--space-8);
  background:
    radial-gradient(1200px 300px at 20% -40%, var(--accent-dim), transparent 60%),
    var(--bg-glass);
  flex-wrap: wrap;
}

.hero-text h1 {
  font-size: var(--text-3xl);
  margin-bottom: var(--space-3);
}

.hero-text p {
  color: var(--text-secondary);
  max-width: 560px;
  margin: 0;
}

.hero-actions {
  display: flex;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.section-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-xl);
  margin-bottom: var(--space-4);
  color: var(--text-primary);
}

.template-grid,
.world-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: var(--space-4);
}

.template-card,
.world-card {
  overflow: hidden;
  display: flex;
  flex-direction: column;
  transition: transform var(--transition-fast), box-shadow var(--transition-fast);
}

.template-card:hover,
.world-card:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-pop), var(--glow-accent);
}

.template-cover,
.world-cover {
  position: relative;
  height: 110px;
  display: flex;
  align-items: flex-end;
  padding: var(--space-3);
}

.world-cover {
  height: 130px;
}

.world-name {
  font-size: var(--text-xl);
  font-weight: 700;
  color: var(--text-primary);
  text-shadow: 0 2px 12px rgba(0, 0, 0, 0.6);
}

.template-body,
.world-body {
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  flex: 1;
}

.template-body h3,
.world-body h3 {
  font-size: var(--text-lg);
}

.world-desc {
  font-size: var(--text-sm);
  color: var(--text-secondary);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  margin: 0;
}

.world-stats {
  display: flex;
  gap: var(--space-4);
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.world-stats span {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}

.world-actions {
  display: flex;
  gap: var(--space-2);
  margin-top: auto;
  flex-wrap: wrap;
}

.modal-mask {
  position: fixed;
  inset: 0;
  z-index: var(--z-modal);
  background: rgba(0, 0, 0, 0.6);
  display: grid;
  place-items: center;
  padding: var(--space-4);
}

.modal {
  max-width: 440px;
  padding: var(--space-6);
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}

.modal p {
  color: var(--text-secondary);
  font-size: var(--text-sm);
  margin: 0;
}

.modal-actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-3);
}
</style>
