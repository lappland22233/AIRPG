<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { Puzzle, Power, PowerOff, Trash2, RefreshCw, ShieldCheck, ShieldAlert, Download, Activity } from "@lucide/vue";
import { useToast } from "@/app/composables/useToast";
import { BUILTIN_PLUGIN_MODULES } from "@/modules/plugin/builtin";
import { pluginManager } from "@/modules/plugin/plugin-manager";
import { addAllowedHost, listAllowedHosts, removeAllowedHost } from "@/modules/plugin/host-whitelist";
import { validateEntry } from "@/modules/plugin/manifest";
import { SENSITIVE_PERMISSIONS } from "@/types";
import type { PluginInstance, PluginPermission } from "@/types";

const { showError, showSuccess } = useToast();
const instances = ref<PluginInstance[]>([]);
const busy = ref(false);
const expanded = ref<string | null>(null);
/** 外链插件主机白名单（默认空 → 无法安装外链插件） */
const hosts = ref<string[]>(listAllowedHosts());
const hostInput = ref("");
/** 外链插件 manifest 来源：粘贴 JSON 或从白名单主机拉取 */
const manifestJson = ref("");
const manifestUrl = ref("");
/** 待确认的外链插件安装（完全信任） */
const pendingTrust = ref<{ manifest: Record<string, unknown>; name: string; entry: string } | null>(null);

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
  if (!diag) return "";
  const where = diag.sandboxed ? "沙箱内运行" : "内置（同 realm）";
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

/** 解析 manifest（粘贴或从白名单主机拉取）→ 进入「完全信任」确认 */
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
    };
  } catch (e) {
    showError((e as Error).message);
  }
}

/** 完全信任确认后安装（沙箱隔离宿主存储与 DOM，但不限制插件的网络出口） */
async function confirmTrustInstall(): Promise<void> {
  const pending = pendingTrust.value;
  if (!pending) return;
  await run(
    () => pluginManager.install(pending.manifest, { trusted: true }).then(() => undefined),
    `已安装外链插件 ${pending.name}（运行在沙箱中）`,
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
      <h2><ShieldAlert :size="16" /> 外链插件（沙箱）</h2>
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
        <div class="modal panel" role="dialog" aria-modal="true">
          <h3>完全信任确认</h3>
          <p>
            即将安装外链插件 <strong>{{ pendingTrust.name }}</strong>，入口：
            <code>{{ pendingTrust.entry }}</code>
          </p>
          <ul class="perm-list">
            <li>插件代码运行在 sandbox iframe（不透明源）中：<strong>读不到</strong>本应用的存储、DOM 与 Cookie。</li>
            <li>插件仍可自行访问网络：<strong>沙箱不限制网络出口</strong>，其可接触到的事件与配置数据可能被外发。</li>
            <li>只能使用沙箱支持的扩展点（公式 / 世界模板 / 叙事钩子 + 命名空间存储）；aiProvider、UI 面板等能力对沙箱插件一律不可用。</li>
          </ul>
          <div class="modal-actions">
            <button class="btn" @click="pendingTrust = null">取消</button>
            <button class="btn btn-danger" :disabled="busy" @click="confirmTrustInstall">完全信任并安装</button>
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
