/**
 * 外链插件模块适配器（P1-6）：把「沙箱内的插件」包装成与内置插件一致的 `PluginModule`，
 * 回合管道与插件管理器无需区分来源。
 *
 * setup 流程：
 * 1. 宿主创建 sandbox iframe（不透明源）并等待 ready；
 * 2. 沙箱内 `import(entry)` 并调用插件 `setup(api)`；
 * 3. 插件对 api 的调用经协议回到宿主，由本适配器映射为宿主门面调用
 *    （权限检查仍由 createPluginApi 与沙箱宿主双重执行）。
 */

import type { Disposable, PluginApi, PluginInstance, PluginLogger, PluginModule } from "@/types";
import { PluginSandboxHost } from "./sandbox-host";
import { parseHookInvoke, type SandboxRegistration } from "./sandbox-bridge";
import { createPluginStorage } from "./plugin-storage";

export class SandboxPluginModule implements PluginModule {
  private host?: PluginSandboxHost;

  constructor(
    private readonly instance: PluginInstance,
    private readonly log: PluginLogger,
    private readonly onFailure: (error: unknown, context: string) => void,
  ) {}

  get manifest() {
    return this.instance.manifest;
  }

  async setup(api: PluginApi): Promise<void> {
    const entry = new URL(this.instance.manifest.entry);
    entry.searchParams.set("worldloom_version", this.instance.manifest.version);
    const host = new PluginSandboxHost({
      pluginId: this.instance.id,
      entry: entry.toString(),
      version: this.instance.manifest.version,
      granted: new Set(this.instance.grantedPermissions),
      storage: api.hasPermission("storage:namespaced") ? api.storage : createPluginStorage(this.instance.id),
      log: this.log,
      onRegister: (registration) => this.applyRegistration(api, registration),
      onFailure: this.onFailure,
    });
    this.host = host;
    try {
      await host.start();
      await host.setup();
    } catch (error) {
      host.dispose();
      this.host = undefined;
      throw error;
    }
  }

  async teardown(): Promise<void> {
    await this.host?.teardown();
    this.host?.dispose();
    this.host = undefined;
  }

  /** 强制拆掉沙箱（失败隔离 / 卸载） */
  dispose(): void {
    this.host?.dispose();
    this.host = undefined;
  }

  /** 沙箱注册声明 → 宿主门面调用（只有可序列化的三种扩展点，其余在安装期已被拒绝） */
  private applyRegistration(api: PluginApi, registration: SandboxRegistration): Disposable {
    const host = this.host;
    if (!host) throw new Error("沙箱未启动，注册请求被拒绝");
    const descriptor = registration.descriptor;
    switch (registration.kind) {
      case "formula": {
        return api.registerFormula({
          name: String(descriptor.name ?? registration.target),
          expression: String(descriptor.expression ?? ""),
          overrideBuiltin: descriptor.overrideBuiltin === true,
        });
      }
      case "worldTemplate": {
        return api.registerWorldTemplate({
          id: String(descriptor.id ?? registration.target),
          template: descriptor.template as never,
        });
      }
      case "narrativeHook": {
        const hookId = String(descriptor.id ?? registration.target);
        return api.registerNarrativeHook({
          id: hookId,
          phase: descriptor.phase as never,
          handler: async (payload) => {
            const result = await host.invokeHook(hookId, payload as unknown as Record<string, unknown>);
            if (!result) return undefined;
            const narration = typeof result.narration === "string" ? result.narration : undefined;
            const promptAddendum = typeof result.promptAddendum === "string" ? result.promptAddendum : undefined;
            return { narration, promptAddendum };
          },
        });
      }
      default:
        throw new Error(`沙箱注册类型不受支持：${String(registration.kind)}`);
    }
  }
}

/** 供宿主回调解析（保留导出便于测试断言协议形状） */
export { parseHookInvoke };
