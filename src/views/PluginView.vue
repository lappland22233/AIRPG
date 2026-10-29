<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import { Puzzle, Power, PowerOff, Trash2, RefreshCw, ShieldCheck, ShieldAlert, Download, Activity } from "@lucide/vue";
import { useToast } from "@/app/composables/useToast";
import { BUILTIN_PLUGIN_MODULES } from "@/modules/plugin/builtin";
import { pluginManager } from "@/modules/plugin/plugin-manager";
import { addAllowedHost, listAllowedHosts, removeAllowedHost } from "@/modules/plugin/host-whitelist";
import { validateEntry } from "@/modules/plugin/manifest";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { pluginDataRepository } from "@/db/repositories/plugin-data-repository";
import { copyLegacyPluginDataToWorld, deleteLegacyPluginData } from "@/modules/plugin/plugin-storage";
import { SENSITIVE_PERMISSIONS } from "@/types";
import type { PluginInstance, PluginPermission, WorldDefinition } from "@/types";

const { showError, showSuccess } = useToast();
const instances = ref<PluginInstance[]>([]);
const worlds = ref<WorldDefinition[]>([]);
const legacyCounts = ref<Record<string, number>>({});
const selectedWorlds = ref<Record<string, string>>({});
const busy = ref(false);
const expanded = ref<string | null>(null);
/** 外链插件主机白名单（默认空 → 无法安装外链插件） */
const hosts = ref<string[]>(listAllowedHosts());
const hostInput = ref("");
/** 外链插件 manifest 来源：粘贴 JSON 或从白名单主机拉取 */
const manifestJson = ref("");
const manifestUrl = ref("");
const externalExecutionMode = ref<"sandbox" | "trusted-main">("sandbox");
/** 待确认的外链插件安装（完全信任） */
const pendingTrust = ref<{ manifest: Record<string, unknown>; name: string; entry: string; version: string; executionMode: "sandbox" | "trusted-main" } | null>(null);
const trustDialog = ref<HTMLElement | null>(null);
let trustTrigger: HTMLElement | null = null;

watch(pendingTrust, async (pending) => {
  if (pending) {
    trustTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    await nextTick();
    trustDialog.value?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  } else {
    await nextTick();
    trustTrigger?.focus();
    trustTrigger = null;
  }
});

function onTrustDialogKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && !busy.value) {
    event.preventDefault();
    pendingTrust.value = null;
    return;
  }
  if (event.key !== "Tab" || !trustDialog.value) return;
  const focusable = [...trustDialog.value.querySelectorAll<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')];
  if (!focusable.length) { event.preventDefault(); return; }
  const current = focusable.indexOf(document.activeElement as HTMLElement);
  if (event.shiftKey && current <= 0) {
    event.preventDefault();
    focusable[focusable.length - 1].focus();
  } else if (!event.shiftKey && (current === -1 || current === focusable.length - 1)) {
    event.preventDefault();
    focusable[0].focus();
  }
}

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
  worlds.value = await worldsRepository.getAll();
  const counts: Record<string, number> = {};
  for (const instance of instances.value) {
    const records = await pluginDataRepository.legacyByPlugin(instance.id);
    counts[instance.id] = records.length;
  }
  legacyCounts.value = counts;
  for (const instance of instances.value) {
    if (!selectedWorlds.value[instance.id] && worlds.value.length > 0) selectedWorlds.value[instance.id] = worlds.value[0].id;
  }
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

function migrateLegacy(instance: PluginInstance): Promise<void> {
  const worldId = selectedWorlds.value[instance.id];
  if (!worldId) return Promise.resolve();
  return run(
    () => copyLegacyPluginDataToWorld(instance.id, worldId).then(() => undefined),
    "旧插件数据已复制到所选世界，旧副本仍保留",
  );
}

function clearLegacy(instance: PluginInstance): Promise<void> {
  if (!window.confirm(`删除插件 ${instance.manifest.name} 的旧全局数据？此操作不可撤销。`)) return Promise.resolve();
  return run(() => deleteLegacyPluginData(instance.id), "旧全局插件数据已删除");
}

function togglePermission(instance: PluginInstance, permission: PluginPermission, granted: boolean): Promise<void> {
  return run(() => pluginManager.setPermission(instance.id, permission, granted), granted ? "已授权" : "已撤销权限");
}

function diagnosticsFor(id: string): string {
  const diag = pluginManager.diagnostics(id);
  if (!diag) return "";
  const where = diag.sandboxed ? "iframe 沙箱" : diag.instance.source === "external" ? "可信主页面执行" : "内置代码";
  return `${where} · 扩展点 ${diag.extensionCount} · 最近日志 ${diag.logs.length}`;
}

/** 白名单管理：只有列在这里的 https 主机才能加载外链插件 */
function addHost(): void {
  try {
    hosts.value = addAllowedHost(hostInput.value);
    hostInput.value = "";
    showSuccess("已加入插件主机白名单");
  } catch (e) {
    showError((e as Error).message);
  }
}

function removeHost(host: string): void {
  hosts.value = removeAllowedHost(host);
  showSuccess(`已移除 ${host}`);
}

/** 解析 manifest（粘贴或从白名单主机拉取）→ 进入执行模式确认 */
async function prepareExternalInstall(source: "json" | "url"): Promise<void> {
  const allowedHosts = listAllowedHosts();
  try {
    let manifest: Record<string, unknown>;
    if (source === "url") {
      const url = manifestUrl.value.trim();
      if (!url) throw new Error("请填写 manifest 地址");
      const check = validateEntry(url, allowedHosts);
      if (!check.ok) throw new Error(`manifest 地址不可用：${check.error}`);
      const response = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
      if (!response.ok) throw new Error(`拉取 manifest 失败：HTTP ${response.status}`);
      manifest = (await response.json()) as Record<string, unknown>;
    } else {
      const parsed: unknown = JSON.parse(manifestJson.value);
      if (!parsed || typeof parsed !== "object") throw new Error("manifest 必须是 JSON 对象");
      manifest = parsed as Record<string, unknown>;
    }
    const entryCheck = validateEntry(manifest.entry, allowedHosts);
    if (!entryCheck.ok) throw new Error(`入口不可用：${entryCheck.error}`);
    if (entryCheck.kind !== "external") {
      throw new Error("该入口是内置模块：请在「可安装的内置插件」区域安装");
    }
    pendingTrust.value = {
      manifest,
      name: String(manifest.name ?? manifest.id ?? "(未命名插件)"),
      entry: String(manifest.entry),
      version: String(manifest.version ?? ""),
      executionMode: externalExecutionMode.value,
    };
  } catch (e) {
    showError((e as Error).message);
  }
}

/** 用户确认执行模式后安装外链插件。 */
async function confirmTrustInstall(): Promise<void> {
  const pending = pendingTrust.value;
  if (!pending) return;
  await run(
    () => pluginManager.install(pending.manifest, { trusted: true, executionMode: pending.executionMode }).then(() => undefined),
    `已安装外链插件 ${pending.name}`,
  );
  pendingTrust.value = null;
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

    <section class="panel install-block">
      <h2><ShieldAlert :size="16" /> 外链插件</h2>
      <p class="hint">
        外链插件运行在 <code>sandbox="allow-scripts"</code> 的 iframe 中（不透明源）：读不到本应用的
        localStorage / IndexedDB / DOM；能力经消息协议回到宿主并按权限逐调用检查。
        沙箱**不限制插件的网络出口**，安装前请确认来源可信。
      </p>
      <div class="field">
        <label class="label" for="plugin-host">插件主机白名单（默认空：无法安装任何外链插件）</label>
        <div class="key-row">
          <input id="plugin-host" v-model="hostInput" class="input" type="text" placeholder="plugins.example.com" />
          <button class="btn btn-sm" :disabled="busy" @click="addHost">加入白名单</button>
        </div>
        <ul v-if="hosts.length > 0" class="perm-list">
          <li v-for="host in hosts" :key="host" class="perm-item">
            <code>{{ host }}</code>
            <button class="btn btn-sm" @click="removeHost(host)">移除</button>
          </li>
        </ul>
        <p v-else class="hint">白名单为空：外链插件入口一律拒绝（fail-closed）。</p>
      </div>
      <div class="field">
        <label class="label" for="plugin-execution-mode">外链插件执行模式</label>
        <select id="plugin-execution-mode" v-model="externalExecutionMode" class="input">
          <option value="sandbox">iframe 沙箱（受限能力）</option>
          <option value="trusted-main">可信主页面执行（完整能力）</option>
        </select>
        <p class="hint">完整能力会在主页面执行插件任意代码，可读取本应用 DOM、IndexedDB、游戏数据与浏览器内 API 密钥。信任绑定入口与声明版本；远端可在不改版本号的情况下替换代码。</p>
      </div>
      <div class="field">
        <label class="label" for="plugin-manifest-url">从白名单主机拉取 manifest（需该主机允许 CORS）</label>
        <div class="key-row">
          <input id="plugin-manifest-url" v-model="manifestUrl" class="input" type="url" placeholder="https://plugins.example.com/foo/plugin.json" />
          <button class="btn btn-sm" :disabled="busy" @click="prepareExternalInstall('url')">拉取并校验</button>
        </div>
      </div>
      <div class="field">
        <label class="label" for="plugin-manifest-json">或直接粘贴 manifest JSON</label>
        <textarea id="plugin-manifest-json" v-model="manifestJson" class="input" rows="5" placeholder='{ "id": "...", "entry": "https://..." }' />
        <button class="btn btn-sm" :disabled="busy" @click="prepareExternalInstall('json')">校验并准备安装</button>
      </div>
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

        <div v-if="legacyCounts[instance.id]" class="legacy-data">
          <p class="hint">检测到 {{ legacyCounts[instance.id] }} 条旧全局插件数据。复制前请选择所属世界；复制成功后可单独删除旧副本。</p>
          <label class="label" :for="`legacy-world-${instance.id}`">迁移目标世界</label>
          <select :id="`legacy-world-${instance.id}`" v-model="selectedWorlds[instance.id]" class="input">
            <option v-for="world in worlds" :key="world.id" :value="world.id">{{ world.name }}</option>
          </select>
          <div class="plugin-actions">
            <button class="btn btn-sm" :disabled="busy || !selectedWorlds[instance.id]" @click="migrateLegacy(instance)">复制到所选世界</button>
            <button class="btn btn-sm btn-danger" :disabled="busy" @click="clearLegacy(instance)">删除旧全局副本</button>
          </div>
        </div>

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

    <transition name="fade">
      <div v-if="pendingTrust" class="modal-mask" @click.self="pendingTrust = null">
        <div ref="trustDialog" class="modal panel" role="dialog" aria-modal="true" aria-labelledby="plugin-trust-title" @keydown="onTrustDialogKeydown">
          <h3 id="plugin-trust-title">外链插件信任确认</h3>
          <p>
            即将安装外链插件 <strong>{{ pendingTrust.name }}</strong>，入口：
            <code>{{ pendingTrust.entry }}</code> · v{{ pendingTrust.version }} · {{ pendingTrust.executionMode === 'trusted-main' ? '可信主页面执行' : 'iframe 沙箱' }}
          </p>
          <ul v-if="pendingTrust.executionMode === 'sandbox'" class="perm-list">
            <li>代码运行于 iframe 沙箱，无法读取本应用的 DOM、IndexedDB 和 Cookie；网络出口不受限制。</li>
            <li>只开放沙箱可表达的扩展点；完整扩展点需选择可信主页面执行。</li>
          </ul>
          <ul v-else class="perm-list">
            <li><strong>插件任意代码将在主页面执行。</strong>它可读取或修改 DOM、IndexedDB、游戏数据和浏览器内 API 密钥，也可发起网络请求。</li>
            <li>PluginApi 权限只检查通过门面的注册调用，不能限制插件直接访问浏览器对象。</li>
            <li>停用会调用 teardown 并撤销扩展点；插件启动的定时器和其他副作用可能要刷新页面才能停止。</li>
            <li>授权绑定当前入口与声明版本；入口或版本升级需要重新确认。但系统不固定代码哈希，托管方可以在相同 URL、相同版本下替换代码。</li>
          </ul>
          <div class="modal-actions">
            <button class="btn" @click="pendingTrust = null">取消</button>
            <button class="btn btn-danger" :disabled="busy" @click="confirmTrustInstall">确认并安装</button>
          </div>
        </div>
      </div>
    </transition>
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

.legacy-data {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-3) 0;
  padding: var(--space-3);
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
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
