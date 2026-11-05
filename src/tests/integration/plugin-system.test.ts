/**
 * 阶段 7 验收：插件生命周期、权限拒绝、异常隔离、扩展点回滚、示例插件生效、存档集成。
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { PluginManager } from "@/modules/plugin/plugin-manager";
import { BUILTIN_PLUGIN_MODULES, exampleAlchemyPack } from "@/modules/plugin/builtin";
import { actionTypeRegistry } from "@/modules/engine/action-type-registry";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { getPluginEventReducer } from "@/modules/engine/plugin-reducer-registry";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { pluginDataRepository, pluginDataId, legacyPluginDataId } from "@/db/repositories/plugin-data-repository";
import { pluginInstancesRepository } from "@/db/repositories/plugin-instances-repository";
import { copyLegacyPluginDataToWorld, createPluginStorage, setActivePluginWorld } from "@/modules/plugin/plugin-storage";
import { exportSaveJson, importSaveFile } from "@/modules/save";
import type { PluginModule, WorldDefinition } from "@/types";

const EXAMPLE_ID = "worldloom.example.alchemy-pack";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let manager: PluginManager;

async function setupGame(): Promise<void> {
  await resetDatabase();
  world = testWorld();
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, { name: "旅行者", startLocationId: world.locations[0].id, startingGold: 100 });
  playerId = runtime.getPlayer()!.id;
}

describe("插件子系统", () => {
  beforeEach(async () => {
    await setupGame();
    manager = new PluginManager();
    await manager.init();
  });

  afterEach(async () => {
    for (const instance of manager.list()) {
      await manager.uninstall(instance.id);
    }
    delete BUILTIN_PLUGIN_MODULES["test-throwing"];
    delete BUILTIN_PLUGIN_MODULES["test-needs-permission"];
    delete BUILTIN_PLUGIN_MODULES["test-recoverable"];
    delete BUILTIN_PLUGIN_MODULES["test-upgrade"];
    setActivePluginWorld(undefined);
  });

  it("示例插件：安装→启用→新行动类型走统一管道产出插件事件并归约状态", async () => {
    await manager.install(exampleAlchemyPack.manifest);
    await manager.enable(EXAMPLE_ID);
    expect(manager.isEnabled(EXAMPLE_ID)).toBe(true);
    expect(actionTypeRegistry.has("brew_elixir")).toBe(true);
    expect(eventTypeRegistry.has("PLUGIN:ELIXIR_BREWED")).toBe(true);
    expect(getPluginEventReducer("PLUGIN:ELIXIR_BREWED")).toBeTruthy();

    const currencyId = world.currencies[0].id;
    const result = await runtime.submit({ type: "brew_elixir", actorId: playerId, parameters: { potency: 2 } });
    expect(result.committed).toBe(true);
    expect(result.events.some((e) => e.type === "PLUGIN:ELIXIR_BREWED")).toBe(true);
    expect(runtime.getPlayer()!.currencies[currencyId]).toBe(90);
    expect(runtime.getPlayer()!.statusEffects.some((e) => e.effectId === "elixir_buff")).toBe(true);

    // 事件溯源：刷新后插件状态效果仍在（归约器已注册）
    const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
    expect(reloaded!.getPlayer()!.statusEffects.some((e) => e.effectId === "elixir_buff")).toBe(true);
  });

  it("停用后扩展点干净回滚", async () => {
    await manager.install(exampleAlchemyPack.manifest);
    await manager.enable(EXAMPLE_ID);
    expect(actionTypeRegistry.has("brew_elixir")).toBe(true);

    await manager.disable(EXAMPLE_ID);
    expect(actionTypeRegistry.has("brew_elixir")).toBe(false);
    expect(eventTypeRegistry.has("PLUGIN:ELIXIR_BREWED")).toBe(false);
    expect(getPluginEventReducer("PLUGIN:ELIXIR_BREWED")).toBeUndefined();
    await expect(runtime.submit({ type: "brew_elixir", actorId: playerId, parameters: { potency: 1 } })).rejects.toThrow(/未登记的行动类型/);
  });

  it("安装同 ID 新版本时先撤销旧扩展并重新启用", async () => {
    const old = { ...exampleAlchemyPack, manifest: { ...exampleAlchemyPack.manifest, version: "1.0.0" } };
    const next = { ...exampleAlchemyPack, manifest: { ...exampleAlchemyPack.manifest, version: "1.1.0" } };
    const original = BUILTIN_PLUGIN_MODULES["example-alchemy-pack"];
    try {
      BUILTIN_PLUGIN_MODULES["example-alchemy-pack"] = old;
      await manager.install(old.manifest);
      await manager.enable(EXAMPLE_ID);
      expect(actionTypeRegistry.has("brew_elixir")).toBe(true);
      BUILTIN_PLUGIN_MODULES["example-alchemy-pack"] = next;
      await manager.install(next.manifest);
      expect(manager.get(EXAMPLE_ID)?.manifest.version).toBe("1.1.0");
      expect(manager.isEnabled(EXAMPLE_ID)).toBe(true);
      expect(actionTypeRegistry.has("brew_elixir")).toBe(true);
      await manager.disable(EXAMPLE_ID);
      expect(actionTypeRegistry.has("brew_elixir")).toBe(false);
    } finally {
      BUILTIN_PLUGIN_MODULES["example-alchemy-pack"] = original;
    }
  });

  it("通过安装入口升级已启用插件时先卸载旧扩展，再启用新版本并重置敏感权限", async () => {
    let teardownCount = 0;
    const makeModule = (version: string, action: string): PluginModule => ({
      manifest: {
        id: "test.upgrade", name: "升级测试", version, engineRange: ">=0.1.0", schemaVersion: 1,
        entry: "builtin:test-upgrade", permissions: ["actionType:register", "uiPanel:register"],
        extensionPoints: [{ kind: "actionType", target: action }], saveData: "included",
      },
      setup(api) {
        api.registerActionType({ type: action, label: action, description: "", parameterSchema: { type: "object" }, execute: () => [] });
      },
      teardown() { teardownCount += 1; },
    });
    const oldModule = makeModule("1.0.0", "old_upgrade_action");
    BUILTIN_PLUGIN_MODULES["test-upgrade"] = oldModule;
    await manager.install(oldModule.manifest);
    await manager.setPermission("test.upgrade", "uiPanel:register", true, { confirmed: true });
    await manager.enable("test.upgrade");
    expect(actionTypeRegistry.has("old_upgrade_action")).toBe(true);
    const newModule = makeModule("2.0.0", "new_upgrade_action");
    BUILTIN_PLUGIN_MODULES["test-upgrade"] = newModule;
    const upgraded = await manager.install(newModule.manifest);
    expect(teardownCount).toBe(1);
    expect(actionTypeRegistry.has("old_upgrade_action")).toBe(false);
    expect(actionTypeRegistry.has("new_upgrade_action")).toBe(true);
    expect(upgraded.status).toBe("enabled");
    expect(upgraded.manifest.version).toBe("2.0.0");
    expect(upgraded.grantedPermissions).not.toContain("uiPanel:register");
    expect((await pluginInstancesRepository.get("test.upgrade"))?.status).toBe("enabled");
  });

  it("应用刷新后按持久化的 enabled 意图重新注册扩展点", async () => {
    await manager.install(exampleAlchemyPack.manifest);
    await manager.enable(EXAMPLE_ID);
    await manager.disable(EXAMPLE_ID);

    const persisted = manager.get(EXAMPLE_ID)!;
    persisted.status = "enabled";
    await pluginInstancesRepository.put(persisted);
    manager = new PluginManager();

    expect(await manager.restoreEnabled()).toContain(EXAMPLE_ID);
    expect(actionTypeRegistry.has("brew_elixir")).toBe(true);
    expect(getPluginEventReducer("PLUGIN:ELIXIR_BREWED")).toBeTruthy();
  });

  it("敏感权限未授权时 setup 失败并标记错误", async () => {
    const module: PluginModule = {
      manifest: {
        id: "test.needs-permission",
        name: "需要权限",
        version: "1.0.0",
        engineRange: ">=0.1.0 <1.0.0",
        schemaVersion: 1,
        entry: "builtin:test-needs-permission",
        permissions: ["uiPanel:register"],
        extensionPoints: [{ kind: "uiPanel", target: "x" }],
        saveData: "included",
      },
      setup(api) {
        api.registerUiPanel({ id: "x", title: "x", location: "game-right", componentKey: "X" });
      },
    };
    BUILTIN_PLUGIN_MODULES["test-needs-permission"] = module;
    await manager.install(module.manifest);
    await expect(manager.enable("test.needs-permission")).rejects.toThrow(/未获得权限/);
    expect(manager.get("test.needs-permission")!.status).toBe("error");
  });

  it("插件异常被隔离：归约器抛错不破坏游戏状态", async () => {
    const module: PluginModule = {
      manifest: {
        id: "test.throwing",
        name: "抛错插件",
        version: "1.0.0",
        engineRange: ">=0.1.0 <1.0.0",
        schemaVersion: 1,
        entry: "builtin:test-throwing",
        permissions: ["actionType:register", "eventType:register"],
        extensionPoints: [
          { kind: "actionType", target: "throw_test" },
          { kind: "eventType", target: "PLUGIN:THROWS" },
        ],
        saveData: "included",
      },
      setup(api) {
        api.registerEventType({
          type: "PLUGIN:THROWS",
          payloadSchema: { type: "object" },
          importance: "B",
          description: "",
          reduce() {
            throw new Error("boom");
          },
        });
        api.registerActionType({
          type: "throw_test",
          label: "t",
          description: "",
          parameterSchema: { type: "object" },
          execute(input) {
            return [{ type: "PLUGIN:THROWS", actorId: input.actorId, payload: {}, reason: "t", importance: "B" }];
          },
        });
      },
    };
    BUILTIN_PLUGIN_MODULES["test-throwing"] = module;
    await manager.install(module.manifest);
    await manager.enable("test.throwing");

    const before = runtime.getState().turnCount;
    const result = await runtime.submit({ type: "throw_test", actorId: playerId, parameters: {} });
    expect(result.committed).toBe(true);
    expect(runtime.getState().turnCount).toBe(before + 1);
    // 归约器异常被记录但未进入隔离（未达阈值）
    expect(manager.get("test.throwing")!.status).toBe("enabled");
    expect(manager.get("test.throwing")!.errorInfo?.failures).toBeGreaterThanOrEqual(1);
    // 游戏可继续
    await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
  });

  it("隔离后恢复并启用会重新执行 setup", async () => {
    let setupCount = 0;
    const module: PluginModule = {
      manifest: {
        id: "test.recoverable",
        name: "可恢复插件",
        version: "1.0.0",
        engineRange: ">=0.1.0 <1.0.0",
        schemaVersion: 1,
        entry: "builtin:test-recoverable",
        permissions: ["actionType:register"],
        extensionPoints: [{ kind: "actionType", target: "recoverable_test" }],
        saveData: "included",
      },
      setup(api) {
        setupCount += 1;
        api.registerActionType({
          type: "recoverable_test",
          label: "恢复测试",
          description: "故意抛错以触发隔离",
          parameterSchema: { type: "object" },
          execute() { throw new Error("runtime failure"); },
        });
      },
    };
    BUILTIN_PLUGIN_MODULES["test-recoverable"] = module;
    await manager.install(module.manifest);
    await manager.enable("test.recoverable");

    for (let i = 0; i < 3; i += 1) {
      await expect(runtime.submit({ type: "recoverable_test", actorId: playerId, parameters: {} })).rejects.toThrow();
    }
    for (let i = 0; i < 20 && manager.get("test.recoverable")?.status !== "isolated"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(manager.get("test.recoverable")?.status).toBe("isolated");

    await manager.restore("test.recoverable");
    await manager.enable("test.recoverable");
    expect(setupCount).toBe(2);
    expect(manager.get("test.recoverable")?.status).toBe("enabled");
    expect(actionTypeRegistry.has("recoverable_test")).toBe(true);
  });

  it("插件数据随存档导出/导入；缺插件数据保留并提示", async () => {
    await manager.install(exampleAlchemyPack.manifest);
    await manager.enable(EXAMPLE_ID);
    await pluginDataRepository.put({ id: pluginDataId(world.id, EXAMPLE_ID, "brews"), worldId: world.id, dataSchemaVersion: 1, pluginId: EXAMPLE_ID, key: "brews", value: 3, updatedAt: Date.now() });
    await pluginDataRepository.put({ id: pluginDataId(world.id, "ghost.plugin", "k"), worldId: world.id, dataSchemaVersion: 1, pluginId: "ghost.plugin", key: "k", value: "orphan", updatedAt: Date.now() });
    const otherWorld = testWorld();
    await worldsRepository.put(otherWorld);
    await pluginDataRepository.put({ id: pluginDataId(otherWorld.id, EXAMPLE_ID, "private"), worldId: otherWorld.id, dataSchemaVersion: 1, pluginId: EXAMPLE_ID, key: "private", value: "other-world-secret", updatedAt: Date.now() });

    const json = await exportSaveJson(world.id, runtime.timelineId);
    expect(json.includes("brews")).toBe(true);
    expect(json.includes("orphan")).toBe(true);
    expect(json.includes("other-world-secret")).toBe(false);

    await pluginDataRepository.delete(pluginDataId(world.id, EXAMPLE_ID, "brews"));
    await pluginDataRepository.delete(pluginDataId(world.id, "ghost.plugin", "k"));
    const imported = await importSaveFile(json);
    const brews = await pluginDataRepository.get(pluginDataId(imported.worldId, EXAMPLE_ID, "brews"));
    expect(brews?.value).toBe(3);
    expect(imported.warnings.some((w) => w.includes("ghost.plugin"))).toBe(true);
  });

  it("插件存储按世界隔离；旧全局数据只能复制到用户指定世界", async () => {
    const storage = createPluginStorage("test.world-scope");
    setActivePluginWorld(world.id);
    await storage.set("value", "world-one");
    await storage.forWorld("world-two").set("value", "world-two");
    expect(await storage.get("value")).toBe("world-one");
    expect(await storage.forWorld("world-two").get("value")).toBe("world-two");

    const legacyId = legacyPluginDataId("test.legacy", "setting");
    await pluginDataRepository.put({ id: legacyId, pluginId: "test.legacy", key: "setting", value: 7, updatedAt: Date.now() });
    expect(await copyLegacyPluginDataToWorld("test.legacy", "target-world")).toBe(1);
    expect((await pluginDataRepository.get(pluginDataId("target-world", "test.legacy", "setting")))?.value).toBe(7);
    expect(await pluginDataRepository.get(legacyId)).toBeDefined();
  });
});
