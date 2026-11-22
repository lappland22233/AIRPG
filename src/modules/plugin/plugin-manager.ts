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
  PluginStorage,
  PluginDataMigrationStep,
  PluginSaveRedactor,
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
import { stagePluginSetupStorage } from "./plugin-storage";
import { stableStringify } from "@/utils/stable-stringify";
import {
  preparePluginDataMigration,
  registerPluginDataMigrator,
  registerPluginSaveRedactor,
  getPluginSaveRedactor,
  getPluginDataMigrators,
} from "./plugin-migration";

export interface InstallOptions {
  /** 外链插件必须经过用户显式信任确认。 */
  trusted?: boolean;
  executionMode?: "sandbox" | "trusted-main";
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
  private readonly loadedModules = new Map<string, PluginModule>();
  /** 插件已注册的数据版本迁移器 */
  private readonly dataMigrators = new Map<string, PluginDataMigrationStep[]>();
  /** 插件已注册的存档脱敏清洗器 */
  private readonly saveRedactors = new Map<string, PluginSaveRedactor>();
  /** persisted status='enabled' is an intent; registrations are process-local. */
  private readonly activePlugins = new Set<string>();
  private readonly storageGuards = new Map<string, { writable: boolean }>();
  private readonly lifecycleLocks = new Map<string, Promise<unknown>>();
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
      sandboxed: instance.source === "external" && (instance.executionMode ?? "sandbox") === "sandbox",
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
   * 解析插件入口：内置模块直接返回；外链插件按授权模式进入沙箱适配器或可信主页面导入。
   */
  private async resolveModule(instance: PluginInstance): Promise<PluginModule | undefined> {
    const entry = instance.manifest.entry;
    if (entry.startsWith("builtin:")) {
      const candidate = BUILTIN_PLUGIN_MODULES[entry.slice("builtin:".length)];
      return candidate?.manifest.id === instance.id && candidate.manifest.version === instance.manifest.version ? candidate : undefined;
    }
    if (instance.executionMode === "trusted-main") {
      const approval = instance.trustedApproval;
      if (!approval || approval.entry !== entry || approval.version !== instance.manifest.version) {
        throw new Error("可信主页面插件授权与当前入口或版本不匹配，请重新确认");
      }
      const url = new URL(entry);
      url.searchParams.set("worldloom_version", instance.manifest.version);
      const imported = await import(/* @vite-ignore */ url.toString()) as Record<string, unknown>;
      const candidate = imported.default && typeof imported.default === "object"
        ? imported.default as Record<string, unknown>
        : imported;
      const manifest = candidate.manifest as Record<string, unknown> | undefined;
      if (typeof candidate.setup !== "function" || manifest?.id !== instance.id || manifest.version !== instance.manifest.version) {
        throw new Error("可信插件模块导出无效，manifest ID 和版本必须与已确认版本一致");
      }
      return candidate as unknown as PluginModule;
    }
    return new SandboxPluginModule(instance, this.logFor(instance.id), (error, context) =>
      this.recordFailure(instance.id, error, context),
    );
  }

  /** 安装（内置或显式 manifest）。外链插件必须显式 `trusted: true`。 */
  async install(input: PluginManifest | unknown, options: InstallOptions = {}): Promise<PluginInstance> {
    await this.init();
    const executionMode = options.executionMode ?? "sandbox";
    const parsed = parseManifest(input as unknown, ENGINE_VERSION, { allowedHosts: listAllowedHosts(), executionMode });
    if (!parsed.ok || !parsed.manifest) {
      throw new Error(`manifest 校验失败：${parsed.errors.join("；")}`);
    }
    const manifest = parsed.manifest;
    const isExternal = manifest.entry.startsWith("https://");
    if (isExternal && !options.trusted) {
      throw new Error(
        `外链插件 ${manifest.id} 需要显式信任确认后才能安装`,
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

    // 重装其他版本必须走升级生命周期，先撤销旧扩展再启用新版本。
    if (existing) return this.upgrade(manifest, { ...options, executionMode });

    const granted = manifest.permissions.filter((p) => !SENSITIVE_PERMISSIONS.has(p));
    const instance: PluginInstance = {
      id: manifest.id,
      manifest,
      status: "installed",
      grantedPermissions: granted,
      installedAt: Date.now(),
      updatedAt: Date.now(),
      source: manifest.entry.startsWith("builtin:") ? "builtin" : "external",
      executionMode: isExternal ? executionMode : undefined,
      trustedApproval: isExternal && options.trusted
        ? { entry: manifest.entry, version: manifest.version, approvedAt: Date.now() }
        : undefined,
    };
    await pluginInstancesRepository.addMany([instance]);
    this.instances.set(instance.id, instance);
    return instance;
  }

  /** 启用：执行 setup()，注册扩展点。 */
  async enable(id: string, options: { silent?: boolean } = {}): Promise<void> {
    return this.withLifecycleLock(id, () => this.doEnable(id, options));
  }

  private async withLifecycleLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleLocks.get(id);
    const pending = previous ? previous.catch(() => {}).then(operation) : operation();
    this.lifecycleLocks.set(id, pending);
    try {
      return await pending;
    } finally {
      if (this.lifecycleLocks.get(id) === pending) this.lifecycleLocks.delete(id);
    }
  }

  private async doEnable(id: string, options: { silent?: boolean }): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    if (this.activePlugins.has(id)) return;
    if ((this.failures.get(id) ?? 0) >= FAILURE_THRESHOLD) {
      await this.setStatus(instance, "isolated");
      throw new Error(`插件 ${id} 连续失败达阈值，已隔离`);
    }
    this.assertExtensionAvailability(instance);
    const module = await this.resolveModule(instance);
    if (!module) throw new Error(`无法解析插件入口：${instance.manifest.entry}`);
    try {
      await this.activateRuntime(instance, module);
    } catch (error) {
      this.recordFailure(id, error, "setup");
      await this.setStatus(instance, (this.failures.get(id) ?? 0) >= FAILURE_THRESHOLD ? "isolated" : "error");
      throw error;
    }
    try {
      await this.setStatus(instance, "enabled");
    } catch (error) {
      await this.deactivateRuntime(id, true);
      throw error;
    }
    if (!options.silent) this.logFor(id).info(`已启用，注册扩展点 ${this.disposables.get(id)?.length ?? 0} 个`);
  }

  private assertExtensionAvailability(instance: PluginInstance): void {
    const conflicts = findExtensionConflicts(instance.id, instance.manifest.extensionPoints);
    if (conflicts.length > 0) {
      const detail = conflicts.map((c) => `${c.kind}:${c.target}（已被 ${c.owner} 占用）`).join("；");
      throw new Error(`扩展点冲突，无法启用插件 ${instance.id}：${detail}`);
    }
  }

  private async activateRuntime(
    instance: PluginInstance, module: PluginModule, storage?: PluginStorage, guard = { writable: true },
  ): Promise<void> {
    const id = instance.id;
    const disposables: Disposable[] = [];
    const api = createPluginApi(
      id,
      new Set(instance.grantedPermissions),
      this.logFor(id),
      (d) => disposables.push(d),
      (error, context) => this.recordFailure(id, error, context),
      {
        getDataSchemaVersion: () => instance.manifest.dataSchemaVersion ?? 1,
        storageOwner: instance.manifest,
        storageCanWrite: () => guard.writable,
        storage,
        onRegisterDataMigrator: (step) => registerPluginDataMigrator(id, step),
        onRegisterSaveRedactor: (redactor) => registerPluginSaveRedactor(id, redactor),
      },
    );
    this.storageGuards.set(id, guard);
    if (module instanceof SandboxPluginModule) this.sandboxModules.set(id, module);
    try {
      await module.setup(api);
    } catch (error) {
      guard.writable = false;
      this.storageGuards.delete(id);
      this.disposeAll(id, disposables);
      this.disposables.delete(id);
      releaseExtensions(id);
      this.sandboxModules.get(id)?.dispose();
      this.sandboxModules.delete(id);
      throw error;
    }
    this.disposables.set(id, disposables);
    this.loadedModules.set(id, module);
    this.activePlugins.add(id);
  }

  /** 停用：反注册全部扩展点，保留数据 */
  async disable(id: string): Promise<void> {
    return this.withLifecycleLock(id, () => this.doDisable(id));
  }

  private async doDisable(id: string): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    await this.setStatus(instance, "disabled");
    await this.deactivateRuntime(id);
  }

  private async deactivateRuntime(id: string, suspendWrites = false): Promise<void> {
    const storageGuard = this.storageGuards.get(id);
    if (suspendWrites && storageGuard) storageGuard.writable = false;
    const module = this.loadedModules.get(id) ?? this.sandboxModules.get(id);
    this.disposeAll(id, this.disposables.get(id) ?? []);
    this.disposables.delete(id);
    this.activePlugins.delete(id);
    try {
      await module?.teardown?.();
    } catch (error) {
      this.logFor(id).warn(`teardown: ${(error as Error).message}`);
    } finally {
      if (storageGuard) storageGuard.writable = false;
      this.storageGuards.delete(id);
      this.sandboxModules.get(id)?.dispose();
      releaseExtensions(id);
      this.sandboxModules.delete(id);
      this.loadedModules.delete(id);
    }
  }

  /** 卸载：停用 + 删除插件数据 + 移除实例 */
  async uninstall(id: string): Promise<void> {
    return this.withLifecycleLock(id, () => this.doUninstall(id));
  }

  private async doUninstall(id: string): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) return;
    await pluginInstancesRepository.deleteIfCurrent(instance);
    await this.deactivateRuntime(id, true);
    this.instances.delete(id);
    this.failures.delete(id);
    this.logs.delete(id);
    this.dataMigrators.delete(id);
    this.saveRedactors.delete(id);
  }

  /** Prepare all namespaces before atomically upgrading persisted data and manifest. */
  async upgrade(input: PluginManifest | unknown, options: InstallOptions = {}): Promise<PluginInstance> {
    await this.init();
    const raw = input as Record<string, unknown>;
    const id = typeof raw?.id === "string" ? raw.id : "";
    return this.withLifecycleLock(id, async () => {
      const existing = this.instances.get(id);
      const executionMode = options.executionMode ?? existing?.executionMode ?? "sandbox";
      const parsed = parseManifest(input, ENGINE_VERSION, { allowedHosts: listAllowedHosts(), executionMode });
      if (!parsed.ok || !parsed.manifest) throw new Error(`manifest 校验失败：${parsed.errors.join("；")}`);
      const manifest = parsed.manifest;
      const isExternal = manifest.entry.startsWith("https://");
      if (isExternal && !options.trusted) {
        throw new Error(`外链插件 ${manifest.id} 升级同样需要重新确认执行模式与来源`);
      }
      const current = this.instances.get(manifest.id);
      if (!current) throw new Error(`插件未安装，无法升级：${manifest.id}`);

      const [baseline, baselineData] = await Promise.all([
        pluginInstancesRepository.get(manifest.id),
        pluginDataRepository.byPlugin(manifest.id),
      ]);
      // Runtime errors can add diagnostics to the local copy without changing the persisted instance.
      const { errorInfo: _runtimeError, ...currentVersion } = current;
      const { errorInfo: _storedError, ...storedVersion } = baseline ?? {};
      if (!baseline || stableStringify(currentVersion) !== stableStringify(storedVersion)) {
        throw new Error("该插件已由其他会话修改，请刷新后重新升级。");
      }

      const wasEnabled = current.status === "enabled";
      const oldRuntime = this.loadedModules.get(manifest.id);
      const previousFailures = this.failures.get(manifest.id);
      const upgraded: PluginInstance = {
        ...baseline,
        manifest,
        executionMode: isExternal ? executionMode : undefined,
        source: isExternal ? "external" : "builtin",
        trustedApproval: isExternal ? { entry: manifest.entry, version: manifest.version, approvedAt: Date.now() } : undefined,
        // Sensitive grants are version-specific and require a fresh confirmation.
        grantedPermissions: manifest.permissions.filter((permission) => !SENSITIVE_PERMISSIONS.has(permission)),
        status: wasEnabled ? "enabled" : current.status === "disabled" ? "disabled" : "installed",
        errorInfo: undefined,
        updatedAt: Date.now(),
      };
      const from = current.manifest.dataSchemaVersion ?? 1;
      const to = manifest.dataSchemaVersion ?? 1;
      if (wasEnabled) this.assertExtensionAvailability(upgraded);
      const candidate = wasEnabled || to > from ? await this.resolveModule(upgraded) : undefined;
      if (!candidate && (wasEnabled || to > from)) throw new Error(`无法解析插件入口：${manifest.entry}`);
      const migrations = await preparePluginDataMigration(manifest.id, baselineData, from, to, [
        ...(candidate?.dataMigrators ?? []),
        ...getPluginDataMigrators(manifest.id),
        ...(oldRuntime?.dataMigrators ?? []),
      ], candidate?.migrateData);
      const replacedIds = new Set(migrations.flatMap((group) => group.before.map((record) => record.id)));
      const upgradedData = [
        ...baselineData.filter((record) => !replacedIds.has(record.id)),
        ...migrations.flatMap((group) => group.after),
      ];
      if (!wasEnabled || !candidate) {
        await pluginInstancesRepository.commitUpgrade(baseline, upgraded, baselineData, migrations);
        this.instances.set(manifest.id, upgraded);
        this.failures.delete(manifest.id);
        return upgraded;
      }

      // Setup can see the migrated values while its supported storage writes are staged.
      // Only pause the old extensions after every namespace has been prepared.
      const guard = { writable: true };
      const staged = stagePluginSetupStorage(manifest.id, manifest, upgradedData, () => guard.writable);
      await this.deactivateRuntime(manifest.id, true);
      try {
        await this.activateRuntime(upgraded, candidate, staged.storage, guard);
        const afterSetup = staged.changes();
        const changedWorlds = new Set(afterSetup.map((group) => group.worldId));
        const replacements = [
          ...migrations.filter((group) => group.worldId === undefined || !changedWorlds.has(group.worldId)),
          ...afterSetup.map(({ worldId, after }) => ({ before: baselineData.filter((record) => record.worldId === worldId), after })),
        ];
        await pluginInstancesRepository.commitUpgrade(baseline, upgraded, baselineData, replacements);
        this.instances.set(manifest.id, upgraded);
        this.failures.delete(manifest.id);
        staged.activate();
      } catch (error) {
        staged.discard();
        await this.deactivateRuntime(manifest.id, true);
        const latest = await pluginInstancesRepository.get(manifest.id);
        if (latest) this.instances.set(manifest.id, latest);
        else this.instances.delete(manifest.id);
        if (previousFailures === undefined) this.failures.delete(manifest.id);
        else this.failures.set(manifest.id, previousFailures);
        // Do not reactivate a stale module if another tab committed a different version.
        if (oldRuntime && latest?.status === "enabled" &&
            latest.manifest.version === current.manifest.version && latest.manifest.entry === current.manifest.entry &&
            latest.manifest.dataSchemaVersion === current.manifest.dataSchemaVersion && latest.executionMode === current.executionMode) {
          const restoreGuard = { writable: true };
          const restoreStorage = stagePluginSetupStorage(manifest.id, latest.manifest,
            await pluginDataRepository.byPlugin(manifest.id), () => restoreGuard.writable);
          try {
            await this.activateRuntime(latest, oldRuntime, restoreStorage.storage, restoreGuard);
            // Re-register the old capabilities without applying setup writes a second time.
            restoreStorage.activate();
          } catch (restoreError) {
            restoreStorage.discard();
            this.logFor(manifest.id).error(`旧版本未改动，但恢复扩展失败：${(restoreError as Error).message}`);
            throw new Error("数据和清单未被升级，但旧版本暂时无法重新启用。", { cause: restoreError });
          }
        }
        throw error;
      }
      if (migrations.length > 0) this.logFor(manifest.id).info(`数据架构版本成功迁移：v${from} -> v${to}`);
      return upgraded;
    });
  }

  /** 获取插件注册或导出的数据迁移规则列表 */
  getDataMigrators(id: string): PluginDataMigrationStep[] {
    const registered = this.dataMigrators.get(id) ?? [];
    const module = this.loadedModules.get(id);
    return [...registered, ...(module?.dataMigrators ?? [])];
  }

  /** 获取插件注册或导出的存档脱敏清洗器 */
  getSaveRedactor(id: string): PluginSaveRedactor | undefined {
    return this.saveRedactors.get(id) ?? this.loadedModules.get(id)?.redactSaveData;
  }

  /** 授权/撤销敏感权限；启用状态下重新 setup 以生效。敏感权限授权需显式确认。 */
  async setPermission(id: string, permission: PluginPermission, granted: boolean, options?: { confirmed?: boolean }): Promise<void> {
    return this.withLifecycleLock(id, () => this.doSetPermission(id, permission, granted, options));
  }

  private async doSetPermission(id: string, permission: PluginPermission, granted: boolean, options?: { confirmed?: boolean }): Promise<void> {
    await this.init();
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`插件未安装：${id}`);
    if (granted && SENSITIVE_PERMISSIONS.has(permission) && !options?.confirmed) {
      throw new Error(`授权敏感权限 ${permission} 需要用户显式确认（传入 confirmed: true）`);
    }
    const set = new Set(instance.grantedPermissions);
    if (granted) set.add(permission);
    else set.delete(permission);
    const updated = { ...instance, grantedPermissions: [...set], updatedAt: Date.now() };
    await pluginInstancesRepository.updateIfCurrent(instance, updated);
    this.instances.set(id, updated);
    if (updated.status === "enabled") {
      await this.deactivateRuntime(id);
      await this.doEnable(id, { silent: true });
    }
  }

  /** 手动恢复被隔离的插件 */
  async restore(id: string): Promise<void> {
    return this.withLifecycleLock(id, async () => {
      await this.init();
      const instance = this.instances.get(id);
      if (!instance) throw new Error(`插件未安装：${id}`);
      await this.setStatus({ ...instance, errorInfo: undefined }, "disabled");
      this.failures.set(id, 0);
    });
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
    const next = { ...instance, status, updatedAt: Date.now() };
    await pluginInstancesRepository.updateIfCurrent(instance, next);
    this.instances.set(instance.id, next);
  }

  private recordFailure(id: string, error: unknown, context = "runtime"): void {
    const count = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, count);
    const instance = this.instances.get(id);
    if (instance) {
      const message = error instanceof Error ? error.message : String(error);
      instance.errorInfo = { message, at: Date.now(), failures: count };
      this.logFor(id).error(`${context}: ${message}（失败 ${count}/${FAILURE_THRESHOLD}）`);
      if (count >= FAILURE_THRESHOLD) {
        void this.withLifecycleLock(id, async () => {
          if (this.instances.get(id) === instance && (this.failures.get(id) ?? 0) >= FAILURE_THRESHOLD) {
            await this.isolate(id);
          }
        }).catch((error) => this.logFor(id).warn((error as Error).message));
      }
    }
  }

  private async isolate(id: string): Promise<void> {
    const instance = this.instances.get(id);
    if (!instance || instance.status === "isolated") return;
    try {
      await this.setStatus(instance, "isolated");
    } finally {
      await this.deactivateRuntime(id, true);
    }
  }
}

export const pluginManager = new PluginManager();
