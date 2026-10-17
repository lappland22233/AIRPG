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
import { parseManifest } from "./manifest";
import { createPluginApi } from "./plugin-api";
import { BUILTIN_PLUGIN_MODULES } from "./builtin";
import { ENGINE_VERSION } from "@/modules/save/save-format";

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

  diagnostics(id: string): PluginDiagnostics | undefined {
    const instance = this.instances.get(id);
    if (!instance) return undefined;
    return {
      instance,
      extensionCount: this.disposables.get(id)?.length ?? 0,
      logs: [...(this.logs.get(id) ?? [])],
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

  private resolveModule(entry: string): PluginModule | undefined {
    if (entry.startsWith("builtin:")) {
      return BUILTIN_PLUGIN_MODULES[entry.slice("builtin:".length)];
    }
    return undefined;
  }

  /** 安装（内置或显式 manifest）。返回实例。 */
  async install(input: PluginManifest | unknown): Promise<PluginInstance> {
    await this.init();
    const parsed = parseManifest(input as unknown, ENGINE_VERSION);
    if (!parsed.ok || !parsed.manifest) {
      throw new Error(`manifest 校验失败：${parsed.errors.join("；")}`);
    }
    const manifest = parsed.manifest;
    const existing = this.instances.get(manifest.id);
    if (existing && existing.manifest.version === manifest.version) {
      throw new Error(`插件已安装：${manifest.id}@${manifest.version}`);
    }
    // 依赖与冲突检查
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      const depInstance = this.instances.get(dep);
      if (!depInstance) throw new Error(`缺少依赖插件：${dep}`);
      void range;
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
    const module = this.resolveModule(instance.manifest.entry);
    if (!module) throw new Error(`无法解析插件入口：${instance.manifest.entry}（外链插件需浏览器环境）`);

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
    const module = this.resolveModule(instance.manifest.entry);
    this.disposeAll(id, this.disposables.get(id) ?? []);
    try {
      await module?.teardown?.();
    } catch (error) {
      this.recordFailure(id, error, "teardown");
    }
    await this.setStatus(instance, "disabled");
  }

  /** 卸载：停用 + 删除插件数据 + 移除实例 */
  async uninstall(id: string): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) return;
    this.disposeAll(id, this.disposables.get(id) ?? []);
    const data = await pluginDataRepository.byPlugin(id);
    if (data.length > 0) await pluginDataRepository.deleteMany(data.map((d) => d.id));
    this.instances.delete(id);
    this.failures.delete(id);
    this.logs.delete(id);
    await pluginInstancesRepository.delete(id);
  }

  /** 升级：同 id 替换 manifest；若原为启用则重新 setup */
  async upgrade(input: PluginManifest | unknown): Promise<PluginInstance> {
    await this.init();
    const parsed = parseManifest(input as unknown, ENGINE_VERSION);
    if (!parsed.ok || !parsed.manifest) throw new Error(`manifest 校验失败：${parsed.errors.join("；")}`);
    const manifest = parsed.manifest;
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
        console.warn(`[lappland] 插件 ${id} 反注册失败：`, error);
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
    await this.setStatus(instance, "isolated");
  }
}

export const pluginManager = new PluginManager();
