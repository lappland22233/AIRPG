<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { Puzzle, Power, PowerOff, Trash2, RefreshCw, ShieldCheck, ShieldAlert, Download, Activity } from "@lucide/vue";
import { useToast } from "@/app/composables/useToast";
import { BUILTIN_PLUGIN_MODULES } from "@/modules/plugin/builtin";
import { pluginManager } from "@/modules/plugin/plugin-manager";
import { SENSITIVE_PERMISSIONS } from "@/types";
import type { PluginInstance, PluginPermission } from "@/types";

const { showError, showSuccess } = useToast();
const instances = ref<PluginInstance[]>([]);
const busy = ref(false);
const expanded = ref<string | null>(null);

const installedIds = computed(() => new Set(instances.value.map((i) => i.id)));
const installableBuiltins = computed(() =>
  Object.values(BUILTIN_PLUGIN_MODULES).filter((m) => !installedIds.value.has(m.manifest.id)),
);

const statusLabels: Record<string, string> = {
  installed: "已安装",
  enabled: "已启用",
  disabled: "已停用",
  isolated: "已隔离",
  error: "错误",
};

onMounted(load);

async function load(): Promise<void> {
  await pluginManager.init();
  await pluginManager.restoreEnabled();
  instances.value = pluginManager.list();
}

async function run(action: () => Promise<void>, message: string): Promise<void> {
  busy.value = true;
  try {
    await action();
    await load();
    showSuccess(message);
  } catch (e) {
    showError((e as Error).message);
  } finally {
    busy.value = false;
  }
}

function installBuiltin(entry: string): Promise<void> {
  const module = BUILTIN_PLUGIN_MODULES[entry.replace("builtin:", "")];
  if (!module) return Promise.resolve();
  return run(() => pluginManager.install(module.manifest).then(() => undefined), `已安装 ${module.manifest.name}`);
}

function enable(id: string): Promise<void> {
  return run(() => pluginManager.enable(id), "插件已启用");
}
function disable(id: string): Promise<void> {
  return run(() => pluginManager.disable(id), "插件已停用");
}
function uninstall(id: string): Promise<void> {
  return run(() => pluginManager.uninstall(id), "插件已卸载");
}
function restore(id: string): Promise<void> {
  return run(() => pluginManager.restore(id), "插件已恢复（需重新启用）");
}

function togglePermission(instance: PluginInstance, permission: PluginPermission, granted: boolean): Promise<void> {
  return run(() => pluginManager.setPermission(instance.id, permission, granted), granted ? "已授权" : "已撤销权限");
}

function diagnosticsFor(id: string): string {
  const diag = pluginManager.diagnostics(id);
  return diag ? `扩展点 ${diag.extensionCount} · 最近日志 ${diag.logs.length}` : "";
}
</script>

<template>
  <div class="plugins-view">
    <header class="page-header">
      <h1><Puzzle :size="22" /> 插件管理</h1>
      <p class="hint">
        插件通过 PluginApi 门面扩展规则/事件/叙事/记忆/UI。敏感权限需显式授权；
        插件异常被隔离，不影响游戏与存档。
      </p>
    </header>

    <section v-if="installableBuiltins.length > 0" class="panel install-block">
      <h2><Download :size="16" /> 可安装的内置插件</h2>
      <div class="install-list">
        <div v-for="module in installableBuiltins" :key="module.manifest.id" class="install-item">
          <div>
            <strong>{{ module.manifest.name }}</strong>
            <span class="chip">v{{ module.manifest.version }}</span>
            <p class="hint">{{ module.manifest.description }}</p>
          </div>
          <button class="btn btn-primary" :disabled="busy" @click="installBuiltin(module.manifest.entry)">
            安装
          </button>
        </div>
      </div>
      <p class="hint">提示：上方按钮按内置模块键安装（entry 为 builtin:example-alchemy-pack）。</p>
    </section>

    <section class="installed">
      <h2>已安装插件（{{ instances.length }}）</h2>
      <div v-if="instances.length === 0" class="empty-state panel">
        <Puzzle :size="36" />
        <p>尚未安装任何插件。</p>
      </div>

      <article v-for="instance in instances" :key="instance.id" class="plugin-card panel">
        <div class="plugin-head">
          <div class="plugin-title">
            <strong>{{ instance.manifest.name }}</strong>
            <span class="chip">{{ instance.id }}</span>
            <span class="chip">v{{ instance.manifest.version }}</span>
            <span
              class="chip"
              :class="{
                'chip-success': instance.status === 'enabled',
                'chip-info': instance.status === 'installed' || instance.status === 'disabled',
                'chip-warning': instance.status === 'isolated',
                'chip-danger': instance.status === 'error',
              }"
            >
              {{ statusLabels[instance.status] ?? instance.status }}
            </span>
          </div>
          <div class="plugin-actions">
            <button
              v-if="instance.status !== 'enabled'"
              class="btn btn-sm"
              :disabled="busy"
              @click="enable(instance.id)"
            >
              <Power :size="14" /> 启用
            </button>
            <button v-else class="btn btn-sm" :disabled="busy" @click="disable(instance.id)">
              <PowerOff :size="14" /> 停用
            </button>
            <button v-if="instance.status === 'isolated' || instance.status === 'error'" class="btn btn-sm" :disabled="busy" @click="restore(instance.id)">
              <RefreshCw :size="14" /> 恢复
            </button>
            <button class="btn btn-sm btn-danger" :disabled="busy" @click="uninstall(instance.id)">
              <Trash2 :size="14" /> 卸载
            </button>
          </div>
        </div>

        <p v-if="instance.errorInfo" class="error-text">
          最近错误：{{ instance.errorInfo.message }}（失败 {{ instance.errorInfo.failures }} 次）
        </p>

        <details class="plugin-detail" :open="expanded === instance.id" @toggle="expanded = expanded === instance.id ? null : instance.id">
          <summary>权限与诊断（{{ instance.grantedPermissions.length }}/{{ instance.manifest.permissions.length }} 已授权）</summary>
          <ul class="perm-list">
            <li v-for="permission in instance.manifest.permissions" :key="permission" class="perm-item">
              <label class="perm-label">
                <input
                  type="checkbox"
                  :checked="instance.grantedPermissions.includes(permission)"
                  :disabled="busy"
                  @change="togglePermission(instance, permission, ($event.target as HTMLInputElement).checked)"
                />
                <code>{{ permission }}</code>
                <span v-if="SENSITIVE_PERMISSIONS.has(permission)"><ShieldAlert :size="12" /> 敏感</span>
              </label>
            </li>
          </ul>
          <p class="hint"><Activity :size="12" /> {{ diagnosticsFor(instance.id) }}</p>
          <p class="hint"><ShieldCheck :size="12" /> 引擎范围 {{ instance.manifest.engineRange }} · 存档策略 {{ instance.manifest.saveData }}</p>
        </details>
      </article>
    </section>
  </div>
</template>

<style scoped>
.plugins-view {
  max-width: 900px;
  margin: 0 auto;
  padding: var(--space-6) var(--space-5) var(--space-10);
  display: flex;
  flex-direction: column;
  gap: var(--space-5);
}

.page-header h1 {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--text-2xl);
  margin-bottom: var(--space-2);
}

.install-block,
.installed h2 {
  padding: var(--space-5);
}

.installed h2 {
  padding: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-3);
}

.install-block h2 {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-lg);
  margin-bottom: var(--space-4);
}

.install-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.install-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3);
  background: var(--bg-inset);
  border-radius: var(--radius-md);
}

.install-item .chip {
  margin-left: var(--space-2);
}

.plugin-card {
  padding: var(--space-4);
  margin-bottom: var(--space-3);
}

.plugin-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.plugin-title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  flex-wrap: wrap;
}

.plugin-actions {
  display: flex;
  gap: var(--space-2);
}

.plugin-detail {
  margin-top: var(--space-3);
}

.plugin-detail summary {
  cursor: pointer;
  color: var(--accent);
  font-size: var(--text-sm);
}

.perm-list {
  list-style: none;
  margin: var(--space-3) 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}

.perm-label {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--text-sm);
  color: var(--text-secondary);
  cursor: pointer;
}

.perm-label code {
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--accent);
}

.perm-label span {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: var(--text-xs);
  color: var(--warning);
}
</style>
