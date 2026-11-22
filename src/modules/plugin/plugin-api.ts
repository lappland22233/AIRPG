/**
 * PluginApi 门面：一切引擎能力经此访问，按声明的权限强制执行。
 * 未声明的能力调用抛出 PluginPermissionError；注册返回 Disposable，停用时统一回滚。
 */

import type {
  Disposable,
  PluginApi,
  PluginLogger,
  PluginPermission,
  PluginStorage,
  PluginManifest,
  ActionTypeDefinition,
  EventTypeDefinition as PluginEventTypeDefinition,
  FormulaDefinition,
  QuestConditionDefinition,
  NarrativeHookDefinition,
  MemoryExtractorDefinition,
  AiProviderDefinition,
  UiPanelDefinition,
  WorldTemplateDefinition,
  DebugTabDefinition,
  SaveMigratorDefinition,
  PluginDataMigrationStep,
  PluginSaveRedactor,
  PluginExtensionPointKind,
} from "@/types";
import type { EventTypeDefinition as CatalogEventTypeDefinition } from "@/modules/engine/event-catalog";
import { actionTypeRegistry } from "@/modules/engine/action-type-registry";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { registerPluginEventReducer } from "@/modules/engine/plugin-reducer-registry";
import { formulaRegistry } from "@/modules/engine/formula/formula-registry";
import { registerCustomCondition, unregisterCustomCondition } from "@/modules/engine/quest-engine";
import { createStateReader } from "@/modules/engine/game-state";
import { registerNarrativeHook } from "@/modules/narrative/narrative-hooks";
import { registerMemoryExtractor } from "@/modules/memory/memory-extractor-registry";
import { registerAdapter, unregisterAdapter } from "@/modules/ai/providers/adapter-registry";
import { registerWorldTemplate, unregisterWorldTemplate } from "@/modules/world/world-templates";
import { registerSaveMigration, unregisterSaveMigration } from "@/modules/save/save-format";
import { registerUiPanel, registerDebugTab, registerPluginComponent } from "./ui-registry";
import { claimExtension } from "./extension-registry";
import { createPluginStorage } from "./plugin-storage";
import type { ActionExecuteContext, ActionExecuteInput, ProposedEvent } from "@/types";

export class PluginPermissionError extends Error {
  constructor(
    public readonly pluginId: string,
    public readonly permission: PluginPermission,
  ) {
    super(`插件 ${pluginId} 未获得权限：${permission}`);
    this.name = "PluginPermissionError";
  }
}

/** 扩展点 → 所需权限 */
export const EXTENSION_PERMISSION: Record<string, PluginPermission> = {
  actionType: "actionType:register",
  eventType: "eventType:register",
  formula: "formula:override",
  questCondition: "questCondition:register",
  narrativeHook: "narrativeHook:register",
  memoryExtractor: "memoryExtractor:register",
  aiProvider: "aiProvider:register",
  uiPanel: "uiPanel:register",
  worldTemplate: "worldTemplate:register",
  debugTab: "debugTab:register",
  saveMigrator: "saveMigrator:register",
};

const noopDisposable: Disposable = { dispose() {} };

export interface PluginApiOptions {
  getDataSchemaVersion?: () => number;
  storageOwner?: PluginManifest;
  storageCanWrite?: () => boolean;
  storage?: PluginStorage;
  onRegisterDataMigrator?: (step: PluginDataMigrationStep) => Disposable;
  onRegisterSaveRedactor?: (redactor: PluginSaveRedactor) => Disposable;
}

export function createPluginApi(
  pluginId: string,
  granted: ReadonlySet<PluginPermission>,
  log: PluginLogger,
  track: (disposable: Disposable) => void,
  onFailure?: (error: unknown, context: string) => void,
  options?: PluginApiOptions,
): PluginApi {
  const require = (permission: PluginPermission): void => {
    if (!granted.has(permission)) {
      log.error(`越权调用被拒绝：${permission}`);
      throw new PluginPermissionError(pluginId, permission);
    }
  };
  const accept = (disposable: Disposable): Disposable => {
    track(disposable);
    return disposable;
  };
  /**
   * 登记扩展点占用 + 绑定领域注册：同一 kind+target 只能有一个插件占用（P2-14 冲突检测）。
   * 占用在 dispose 时一并释放。
   */
  const acceptWithClaim = (kind: PluginExtensionPointKind, target: string, dispose: () => void): Disposable => {
    const claim = claimExtension(pluginId, kind, target);
    if (!claim.ok) {
      throw new Error(`扩展点 ${kind}:${target} 已被插件 ${claim.owner} 占用，无法重复注册`);
    }
    return accept({
      dispose() {
        try {
          dispose();
        } finally {
          claim.release();
        }
      },
    });
  };
  /** 隔离包装：捕获插件运行时异常，记录失败，不影响主流程 */
  const isolate = <T>(fn: () => T, context: string, fallback: (error: unknown) => T): T => {
    try {
      return fn();
    } catch (error) {
      log.error(`${context} 执行异常（已隔离）：${(error as Error).message}`);
      onFailure?.(error, context);
      return fallback(error);
    }
  };

  return {
    pluginId,
    hasPermission: (p) => granted.has(p),

    registerActionType(def: ActionTypeDefinition): Disposable {
      require(EXTENSION_PERMISSION.actionType);
      const wrapped: ActionTypeDefinition = {
        ...def,
        execute(input: ActionExecuteInput, ctx: ActionExecuteContext): ProposedEvent[] {
          return isolate(
            () => def.execute(input, ctx),
            `actionType:${def.type}`,
            (error) => {
              throw error;
            },
          );
        },
      };
      actionTypeRegistry.register(wrapped, { override: false });
      return acceptWithClaim("actionType", def.type, () => actionTypeRegistry.unregister(def.type));
    },

    registerEventType(def: PluginEventTypeDefinition): Disposable {
      require(EXTENSION_PERMISSION.eventType);
      if (!def.type.startsWith("PLUGIN:")) {
        throw new Error(`插件事件类型必须以 "PLUGIN:" 前缀：${def.type}`);
      }
      const catalogDef: CatalogEventTypeDefinition = {
        type: def.type,
        description: def.description,
        payloadSchema: def.payloadSchema,
        importance: def.importance,
        defaultTier: "conditional",
      };
      eventTypeRegistry.register(catalogDef, { override: false });
      const disposables: Disposable[] = [{ dispose: () => eventTypeRegistry.unregister(def.type) }];
      if (def.reduce) {
        const reduce = def.reduce;
        disposables.push(
          registerPluginEventReducer(def.type, (state, event) => {
            isolate(() => reduce(state, event), `eventType:${def.type}.reduce`, () => undefined);
          }),
        );
      }
      return acceptWithClaim("eventType", def.type, () => {
        for (const d of disposables) d.dispose();
      });
    },

    registerFormula(def: FormulaDefinition): Disposable {
      require(EXTENSION_PERMISSION.formula);
      const { previous } = formulaRegistry.overrideByName(def.name, def.expression);
      return acceptWithClaim("formula", def.name, () => void formulaRegistry.overrideByName(def.name, previous));
    },

    registerQuestCondition(def: QuestConditionDefinition): Disposable {
      require(EXTENSION_PERMISSION.questCondition);
      registerCustomCondition(def.id, (params, state) => def.evaluate(params, createStateReader(state)));
      return acceptWithClaim("questCondition", def.id, () => unregisterCustomCondition(def.id));
    },

    registerNarrativeHook(def: NarrativeHookDefinition): Disposable {
      require(EXTENSION_PERMISSION.narrativeHook);
      const disposable = registerNarrativeHook(def);
      return acceptWithClaim("narrativeHook", def.id, () => disposable.dispose());
    },

    registerMemoryExtractor(def: MemoryExtractorDefinition): Disposable {
      require(EXTENSION_PERMISSION.memoryExtractor);
      const disposable = registerMemoryExtractor(def);
      return acceptWithClaim("memoryExtractor", def.id, () => disposable.dispose());
    },

    registerAiProvider(def: AiProviderDefinition): Disposable {
      require(EXTENSION_PERMISSION.aiProvider);
      // 包装工厂：剔除 apiKey 后再传给插件，真实凭据由宿主在请求级注入 (request.apiKey)
      const wrappedFactory = (config: import("@/types/ai").AiConfig) => {
        const { apiKey: _stripped, ...safeConfig } = config;
        return def.createAdapter(safeConfig);
      };
      registerAdapter(def.id, wrappedFactory);
      return acceptWithClaim("aiProvider", def.id, () => unregisterAdapter(def.id));
    },

    registerUiPanel(def: UiPanelDefinition): Disposable {
      require(EXTENSION_PERMISSION.uiPanel);
      const disposable = registerUiPanel(def);
      return acceptWithClaim("uiPanel", def.id, () => disposable.dispose());
    },

    registerUiComponent(key: string, component: unknown): Disposable {
      require(EXTENSION_PERMISSION.uiPanel);
      const disposable = registerPluginComponent(key, component as never);
      return acceptWithClaim("uiPanel", `component:${key}`, () => disposable.dispose());
    },

    registerWorldTemplate(def: WorldTemplateDefinition): Disposable {
      require(EXTENSION_PERMISSION.worldTemplate);
      registerWorldTemplate(def.template);
      return acceptWithClaim("worldTemplate", def.id, () => unregisterWorldTemplate(def.id));
    },

    registerDebugTab(def: DebugTabDefinition): Disposable {
      require(EXTENSION_PERMISSION.debugTab);
      const disposable = registerDebugTab(def);
      return acceptWithClaim("debugTab", def.id, () => disposable.dispose());
    },

    registerSaveMigrator(def: SaveMigratorDefinition): Disposable {
      require(EXTENSION_PERMISSION.saveMigrator);
      const key = `plugin:${pluginId}:${def.id}`;
      registerSaveMigration({
        id: key,
        fromVersion: def.fromVersion,
        toVersion: def.toVersion,
        description: `插件 ${pluginId} 迁移器 ${def.id}`,
        migrate: (s) => def.migrate(s) as Record<string, unknown>,
      });
      return acceptWithClaim("saveMigrator", def.id, () => unregisterSaveMigration(key));
    },

    registerDataMigrator(step: PluginDataMigrationStep): Disposable {
      if (options?.onRegisterDataMigrator) {
        return accept(options.onRegisterDataMigrator(step));
      }
      return noopDisposable;
    },

    registerSaveRedactor(redactor: PluginSaveRedactor): Disposable {
      if (options?.onRegisterSaveRedactor) {
        return accept(options.onRegisterSaveRedactor(redactor));
      }
      return noopDisposable;
    },

    get storage() {
      require("storage:namespaced");
      const underlying = options?.storage ?? createPluginStorage(pluginId, options?.getDataSchemaVersion, options?.storageOwner, options?.storageCanWrite);
      return new Proxy(underlying, {
        get(target, prop, receiver) {
          // 每次访问时实时检查权限（撤销即失效）
          if (!granted.has("storage:namespaced")) {
            throw new PluginPermissionError(pluginId, "storage:namespaced");
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    },

    log,
  };
}

export { noopDisposable };
