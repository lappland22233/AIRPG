/**
 * 插件管理器：安装 / 启用 / 停用 / 卸载 / 升级 / 隔离，扩展点注册与回滚，异常隔离，诊断。
 */

import { uuid } from "@/db/uuid";
import type {
  Disposable,
  PluginInstance,
  PluginLogger,
  PluginManifest,
  PluginModule,
  PluginPermission,
  PluginStatus,
} from "@/types";
import { SENSITIVE_PERMISSIONS } from "@/types";
import { pluginInstancesRepository } from "@/db/repositories/plugin-instances-repository";
import { pluginDataRepository } from "@/db/repositories/plugin-data-repository";
import { parseManifest, satisfies } from "./manifest";
import { createPluginApi } from "./plugin-api";
import { BUILTIN_PLUGIN_MODULES } from "./builtin";
import { ENGINE_VERSION } from "@/modules/save/save-format";
import { findExtensionConflicts, extensionsOf, releaseExtensions, type ExtensionClaim } from "./extension-registry";
import { listAllowedHosts } from "./host-whitelist";
import { SandboxPluginModule } from "./sandbox-module";

export interface InstallOptions {
  /**
   * 外链插件的「完全信任」确认（P1-6）：沙箱隔离宿主存储与 DOM，
   * 但不限制插件的网络出口 —— 安装外链插件必须由用户显式确认后才能进行。
   */
  trusted?: boolean;
}

export interface PluginDiagnosticsExtra {
  /** 该插件占用的扩展点（kind:target） */
  extensions: ExtensionClaim[];
  /** 是否运行在沙箱中（外链插件） */
  sandboxed: boolean;
}

export const FAILURE_THRESHOLD = 3;
const LOG_LIMIT = 100;

export interface PluginDiagnostics {
  instance: PluginInstance;
  extensionCount: number;
  logs: string[];
}

export class PluginManager {
  private readonly instances = new Map<string, PluginInstance>();
  private readonly disposables = new Map<string, Disposable[]>();
  private readonly failures = new Map<string, number>();
  private readonly logs = new Map<string, string[]>();
  /** 外链插件的沙箱模块（每个插件一个 iframe 会话） */
  private readonly sandboxModules = new Map<string, SandboxPluginModule>();
  private loaded = false;

  /** 从仓库加载已安装插件（应用启动时调用） */
  async init(): Promise<void> {
    if (this.loaded) return;
    const all = await pluginInstancesRepository.getAll();
    for (const instance of all) this.instances.set(instance.id, instance);
    this.loaded = true;
  }

  /** 恢复所有处于 enabled 的插件（重新执行 setup） */
  async restoreEnabled(): Promise<string[]> {
    await this.init();
    const restored: string[] = [];
    for (const instance of this.instances.values()) {
      if (instance.status === "enabled") {
        try {
          await this.enable(instance.id, { silent: true });
          restored.push(instance.id);
        } catch (error) {
          this.recordFailure(instance.id, error);
        }
      }
    }
    return restored;
  }

  list(): PluginInstance[] {
    return [...this.instances.values()];
  }

  get(id: string): PluginInstance | undefined {
    return this.instances.get(id);
  }

  isEnabled(id: string): boolean {
    return this.instances.get(id)?.status === "enabled";
  }

  diagnostics(id: string): PluginDiagnostics & PluginDiagnosticsExtra | undefined {
    const instance = this.instances.get(id);
    if (!instance) return undefined;
    return {
      instance,
      extensionCount: this.disposables.get(id)?.length ?? 0,
      logs: [...(this.logs.get(id) ?? [])],
      extensions: extensionsOf(id),
      sandboxed: this.sandboxModules.has(id),
    };
  }

  private logFor(id: string): PluginLogger {
    const push = (level: string, message: string): void => {
      const line = `[${new Date().toISOString()}] ${level} ${message}`;
      const buffer = this.logs.get(id) ?? [];
      buffer.push(line);
      if (buffer.length > LOG_LIMIT) buffer.shift();
      this.logs.set(id, buffer);
    };
    return {
      debug: (m) => push("debug", m),
      info: (m) => push("info", m),
      warn: (m) => push("warn", m),
      error: (m) => push("error", m),
    };
  }

  /**
   * 解析插件入口：内置模块直接返回；外链入口返回沙箱适配器（模块级缓存，便于 teardown 精确收口）。
   */
  private resolveModule(instance: PluginInstance): PluginModule | undefined {
    const entry = instance.manifest.entry;
    if (entry.startsWith("builtin:")) {
      return BUILTIN_PLUGIN_MODULES[entry.slice("builtin:".length)];
    }
    const existing = this.sandboxModules.get(instance.id);
    if (existing) return existing;
    const module = new SandboxPluginModule(instance, this.logFor(instance.id), (error, context) =>
      this.recordFailure(instance.id, error, context),
    );
    this.sandboxModules.set(instance.id, module);
    return module;
  }

  /** 安装（内置或显式 manifest）。外链插件必须显式 `trusted: true`。 */
  async install(input: PluginManifest | unknown, options: InstallOptions = {}): Promise<PluginInstance> {
    await this.init();
    const parsed = parseManifest(input as unknown, ENGINE_VERSION, { allowedHosts: listAllowedHosts() });
    if (!parsed.ok || !parsed.manifest) {
      throw new Error(`manifest 校验失败：${parsed.errors.join("；")}`);
    }
    const manifest = parsed.manifest;
    const isExternal = manifest.entry.startsWith("https://");
    if (isExternal && !options.trusted) {
      throw new Error(
        `外链插件 ${manifest.id} 需要显式的「完全信任」确认后才能安装（沙箱隔离宿主存储与 DOM，但不限制插件的网络出口）`,
      );
    }
    const existing = this.instances.get(manifest.id);
    if (existing && existing.manifest.version === manifest.version) {
      throw new Error(`插件已安装：${manifest.id}@${manifest.version}`);
    }
    // 依赖 semver 校验与冲突检查
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      const depInstance = this.instances.get(dep);
      if (!depInstance) throw new Error(`缺少依赖插件：${dep}（要求 ${range}）`);
      if (!satisfies(range, depInstance.manifest.version)) {
        throw new Error(`依赖版本不满足：${dep} 已安装 ${depInstance.manifest.version}，要求 ${range}`);
      }
    }
    for (const conflict of manifest.conflicts ?? []) {
      if (this.instances.has(conflict)) throw new Error(`与已安装插件冲突：${conflict}`);
    }

    const granted = manifest.permissions.filter((p) => !SENSITIVE_PERMISSIONS.has(p));
    const instance: PluginInstance = {
      id: manifest.id,
      manifest,
      status: "installed",
      grantedPermissions: granted,
      installedAt: existing?.installedAt ?? Date.now(),
      updatedAt: Date.now(),
      source: manifest.entry.startsWith("builtin:") ? "builtin" : "external",
    };
    this.instances.set(instance.id, instance);
    await pluginInstancesRepository.put(instance);
    return instance;
  }

  /** 启用：执行 setup()，注册扩展点 */
  async enable(id: string, options: { silent?: boolean } = {}): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    if (instance.status === "enabled") return;
    if ((this.failures.get(id) ?? 0) >= FAILURE_THRESHOLD) {
      await this.setStatus(instance, "isolated");
      throw new Error(`插件 ${id} 连续失败达阈值，已隔离`);
    }
    // 扩展点冲突预检（P2-14）：与已启用插件占用同一 kind+target 时直接拒绝，避免 setup 到一半失败
    const conflicts = findExtensionConflicts(id, instance.manifest.extensionPoints);
    if (conflicts.length > 0) {
      const detail = conflicts.map((c) => `${c.kind}:${c.target}（已被 ${c.owner} 占用）`).join("；");
      throw new Error(`扩展点冲突，无法启用插件 ${id}：${detail}`);
    }
    const module = this.resolveModule(instance);
    if (!module) throw new Error(`无法解析插件入口：${instance.manifest.entry}`);

    const disposables: Disposable[] = [];
    const api = createPluginApi(
      id,
      new Set(instance.grantedPermissions),
      this.logFor(id),
      (d) => disposables.push(d),
      (error, context) => this.recordFailure(id, error, context),
    );
    try {
      await module.setup(api);
    } catch (error) {
      this.disposeAll(id, disposables);
      releaseExtensions(id);
      this.sandboxModules.get(id)?.dispose();
      this.recordFailure(id, error, "setup");
      await this.setStatus(instance, (this.failures.get(id) ?? 0) >= FAILURE_THRESHOLD ? "isolated" : "error");
      throw error;
    }
    this.disposables.set(id, disposables);
    await this.setStatus(instance, "enabled");
    if (!options.silent) this.logFor(id).info(`已启用，注册扩展点 ${disposables.length} 个`);
  }

  /** 停用：反注册全部扩展点，保留数据 */
  async disable(id: string): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    const module = this.sandboxModules.get(id);
    this.disposeAll(id, this.disposables.get(id) ?? []);
    try {
      await module?.teardown?.();
    } catch (error) {
      this.recordFailure(id, error, "teardown");
    }
    releaseExtensions(id);
    this.sandboxModules.delete(id);
    await this.setStatus(instance, "disabled");
  }

  /** 卸载：停用 + 删除插件数据 + 移除实例 */
  async uninstall(id: string): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) return;
    this.disposeAll(id, this.disposables.get(id) ?? []);
    releaseExtensions(id);
    this.sandboxModules.get(id)?.dispose();
    this.sandboxModules.delete(id);
    const data = await pluginDataRepository.byPlugin(id);
    if (data.length > 0) await pluginDataRepository.deleteMany(data.map((d) => d.id));
    this.instances.delete(id);
    this.failures.delete(id);
    this.logs.delete(id);
    await pluginInstancesRepository.delete(id);
  }

  /** 升级：同 id 替换 manifest；若原为启用则重新 setup */
  async upgrade(input: PluginManifest | unknown, options: InstallOptions = {}): Promise<PluginInstance> {
    await this.init();
    const parsed = parseManifest(input as unknown, ENGINE_VERSION, { allowedHosts: listAllowedHosts() });
    if (!parsed.ok || !parsed.manifest) throw new Error(`manifest 校验失败：${parsed.errors.join("；")}`);
    const manifest = parsed.manifest;
    if (manifest.entry.startsWith("https://") && !options.trusted) {
      throw new Error(`外链插件 ${manifest.id} 升级同样需要「完全信任」确认`);
    }
    const existing = this.instances.get(manifest.id);
    if (!existing) throw new Error(`插件未安装，无法升级：${manifest.id}`);
    const wasEnabled = existing.status === "enabled";
    if (wasEnabled) await this.disable(manifest.id);
    const granted = manifest.permissions.filter((p) => !SENSITIVE_PERMISSIONS.has(p));
    const upgraded: PluginInstance = {
      ...existing,
      manifest,
      grantedPermissions: granted,
      status: "installed",
      updatedAt: Date.now(),
    };
    this.instances.set(manifest.id, upgraded);
    await pluginInstancesRepository.put(upgraded);
    if (wasEnabled) await this.enable(manifest.id);
    return this.instances.get(manifest.id)!;
  }

  /** 授权/撤销敏感权限；启用状态下重新 setup 以生效 */
  async setPermission(id: string, permission: PluginPermission, granted: boolean): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    const set = new Set(instance.grantedPermissions);
    if (granted) set.add(permission);
    else set.delete(permission);
    instance.grantedPermissions = [...set];
    instance.updatedAt = Date.now();
    await pluginInstancesRepository.put(instance);
    if (instance.status === "enabled") {
      await this.disable(id);
      await this.enable(id, { silent: true });
    }
  }

  /** 手动恢复被隔离的插件 */
  async restore(id: string): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    this.failures.set(id, 0);
    if (instance.errorInfo) instance.errorInfo = undefined;
    await this.setStatus(instance, "disabled");
  }

  private disposeAll(id: string, disposables: Disposable[]): void {
    for (const d of disposables) {
      try {
        d.dispose();
      } catch (error) {
        console.warn(`[worldloom] 插件 ${id} 反注册失败：`, error);
      }
    }
    this.disposables.set(id, []);
  }

  private async setStatus(instance: PluginInstance, status: PluginStatus): Promise<void> {
    instance.status = status;
    instance.updatedAt = Date.now();
    this.instances.set(instance.id, instance);
    await pluginInstancesRepository.put(instance);
  }

  private recordFailure(id: string, error: unknown, context = "runtime"): void {
    const count = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, count);
    const instance = this.instances.get(id);
    if (instance) {
      instance.errorInfo = { message: (error as Error).message ?? String(error), at: Date.now(), failures: count };
      this.logFor(id).error(`${context}: ${instance.errorInfo.message}（失败 ${count}/${FAILURE_THRESHOLD}）`);
      if (count >= FAILURE_THRESHOLD) {
        void this.isolate(id);
      }
    }
  }

  private async isolate(id: string): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance || instance.status === "isolated") return;
    this.disposeAll(id, this.disposables.get(id) ?? []);
    releaseExtensions(id);
    this.sandboxModules.get(id)?.dispose();
    this.sandboxModules.delete(id);
    await this.setStatus(instance, "isolated");
  }
}

export const pluginManager = new PluginManager();
