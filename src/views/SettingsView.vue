<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { Moon, Sun, HardDrive, Trash2, RefreshCw, Download } from "@lucide/vue";
import { useSettingsStore } from "@/app/stores/settings";
import { useWorldStore } from "@/app/stores/world";
import { useToast } from "@/app/composables/useToast";
import { estimateStorage } from "@/db/indexed-db";
import { runInTransaction } from "@/db/indexed-db";
import { STORE_NAMES } from "@/db/schema";
import { clearLegacyLocalKeys } from "@/modules/ai/secure-config";

const settings = useSettingsStore();
const worldStore = useWorldStore();
const { showError, showSuccess } = useToast();

const storageText = ref("—");
const confirmClear = ref(false);

const worldCount = computed(() => worldStore.worlds.length);

async function refreshStorage(): Promise<void> {
  const est = await estimateStorage();
  if (!est) {
    storageText.value = "当前浏览器不支持存储估算";
    return;
  }
  const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  storageText.value = `已用 ${mb(est.usage)} / 配额 ${est.quota > 0 ? mb(est.quota) : "未知"}`;
}

onMounted(async () => {
  await worldStore.loadWorlds();
  await refreshStorage();
});

function exportAllWorlds(): void {
  const payload = JSON.stringify({ format: "lappland-worlds-bundle", worlds: worldStore.worlds }, null, 2);
  const blob = new Blob([payload], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "lappland-worlds-bundle.json";
  a.click();
  URL.revokeObjectURL(url);
  showSuccess(`已导出 ${worldCount.value} 个世界`);
}

async function clearAllData(): Promise<void> {
  try {
    await runInTransaction([...STORE_NAMES], "readwrite", (tx) => {
      for (const name of STORE_NAMES) {
        if (name === "schemaVersions") continue;
        tx.objectStore(name).clear();
      }
    });
    // P2-1：密钥只存 IndexedDB，但旧版本双写可能留下 localStorage 明文键，一并清理
    const purgedKeys = clearLegacyLocalKeys();
    await worldStore.loadWorlds();
    await refreshStorage();
    showSuccess(purgedKeys > 0 ? `本地数据已清空（另清理 ${purgedKeys} 个遗留明文密钥）` : "本地数据已清空");
  } catch (e) {
    showError(`清空失败：${(e as Error).message}`);
  } finally {
    confirmClear.value = false;
  }
}
</script>

<template>
  <div class="settings">
    <header class="page-header">
      <h1>设置</h1>
      <p class="hint">外观、本地数据与安全说明。</p>
    </header>

    <section class="panel settings-block">
      <h2>外观</h2>
      <div class="theme-row">
        <button class="theme-option" :class="{ active: settings.theme === 'dark' }" @click="settings.setTheme('dark')">
          <Moon :size="20" />
          <span>暗色（默认）</span>
        </button>
        <button class="theme-option" :class="{ active: settings.theme === 'light' }" @click="settings.setTheme('light')">
          <Sun :size="20" />
          <span>浅色</span>
        </button>
      </div>
    </section>

    <section class="panel settings-block">
      <h2>AI 服务</h2>
      <p class="hint">配置 OpenAI 兼容的服务商、模型与参数。密钥默认仅会话内存保存。</p>
      <div class="button-row">
        <RouterLink to="/settings/ai" class="btn btn-primary">打开 AI 配置</RouterLink>
      </div>
    </section>

    <section class="panel settings-block">
      <h2><HardDrive :size="18" /> 本地数据</h2>
      <p class="storage-line">{{ storageText }}</p>
      <p class="hint">本地世界 {{ worldCount }} 个。存档保存在当前浏览器的 IndexedDB 中；清理浏览器数据会丢失本地存档，请定期导出 JSON 备份。</p>
      <div class="button-row">
        <button class="btn" @click="refreshStorage"><RefreshCw :size="15" /> 刷新存储信息</button>
        <button class="btn" @click="exportAllWorlds"><Download :size="15" /> 导出全部世界</button>
      </div>
    </section>

    <section class="panel settings-block danger-block">
      <h2>危险操作</h2>
      <p class="hint">清空所有本地数据（世界定义、存档槽、插件数据等）。此操作不可撤销。</p>
      <div class="button-row">
        <button v-if="!confirmClear" class="btn btn-danger" @click="confirmClear = true">
          <Trash2 :size="15" /> 清空本地数据
        </button>
        <template v-else>
          <span class="confirm-text">确定要清空全部本地数据吗？</span>
          <button class="btn btn-danger" @click="clearAllData">确认清空</button>
          <button class="btn" @click="confirmClear = false">取消</button>
        </template>
      </div>
    </section>

    <section class="panel settings-block">
      <h2>关于与安全说明</h2>
      <ul class="about-list">
        <li>lappland Engine v0.1.0 · 纯静态前端，无自建后端。</li>
        <li>AI 服务的 API Key 默认仅保存在会话内存；导出存档与日志均不含密钥。</li>
        <li>浏览器内的 API Key 无法对使用者本人保密，请勿在共享设备上选择"本地保存"。</li>
        <li>部分服务商可能限制浏览器跨域（CORS）调用，届时请按提示更换服务地址或自建代理。</li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.settings {
  max-width: 760px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.page-header h1 {
  font-size: var(--text-2xl);
  margin-bottom: var(--space-2);
}

.settings-block {
  padding: var(--space-5);
}

.settings-block h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-4);
}

.theme-row {
  display: flex;
  gap: var(--space-3);
}

.theme-option {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-4);
  font: inherit;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: all var(--transition-fast);
}

.theme-option:hover {
  border-color: var(--border-strong);
}

.theme-option.active {
  color: var(--accent);
  border-color: var(--border-accent);
  background: var(--accent-dim);
  box-shadow: var(--glow-accent);
}

.storage-line {
  font-family: var(--font-mono);
  font-size: var(--text-sm);
  color: var(--text-primary);
}

.button-row {
  display: flex;
  gap: var(--space-3);
  margin-top: var(--space-4);
  flex-wrap: wrap;
  align-items: center;
}

.confirm-text {
  font-size: var(--text-sm);
  color: var(--warning);
  font-weight: 600;
}

.danger-block {
  border-color: rgba(229, 100, 94, 0.3);
}

.about-list {
  margin: 0;
  padding-left: var(--space-5);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
</style>
