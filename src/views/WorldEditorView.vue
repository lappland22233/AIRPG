<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { Save, Download, CheckCircle2, AlertTriangle, ArrowLeft } from "@lucide/vue";
import { useWorldStore } from "@/app/stores/world";
import { useToast } from "@/app/composables/useToast";
import { deepClone } from "@/utils/clone";
import { validateWorld, checkWorldLaunchable } from "@/modules/world";
import type { WorldDefinition } from "@/types";
import WorldBasicSection from "@/components/world/WorldBasicSection.vue";
import WorldLoreSection from "@/components/world/WorldLoreSection.vue";
import WorldAttributesSection from "@/components/world/WorldAttributesSection.vue";
import WorldLocationsSection from "@/components/world/WorldLocationsSection.vue";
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
  { key: "narrative", label: "叙事" },
  { key: "validate", label: "校验" },
] as const;

type SectionKey = (typeof sections)[number]["key"];

const activeSection = ref<SectionKey>("basic");
const draft = ref<WorldDefinition | null>(null);
const loaded = ref(false);
const dirty = ref(false);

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
  a.download = `lappland-world-${draft.value.name}.json`;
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
        <button class="btn btn-primary" :disabled="validation ? !validation.ok : false" @click="save">
          <Save :size="15" /> 保存
        </button>
      </div>
    </header>

    <div class="editor-body">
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
        <WorldLoreSection v-else-if="activeSection === 'lore'" v-model="draft" />
        <WorldAttributesSection v-else-if="activeSection === 'attributes'" v-model="draft" />
        <WorldLocationsSection v-else-if="activeSection === 'locations'" v-model="draft" />
        <WorldNarrativeSection v-else-if="activeSection === 'narrative'" v-model="draft" />

        <div v-else class="validate-panel">
          <div v-if="launchable?.ok" class="validate-ok">
            <CheckCircle2 :size="20" />
            <div>
              <strong>启动检查通过</strong>
              <p class="hint">可以开始冒险。角色创建与回合管道将在阶段 2 开放。</p>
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
