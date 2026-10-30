/**
 * 阶段二验收：插件数据架构版本迁移机制与 redacted 存档脱敏导出能力。
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { PluginManager } from "@/modules/plugin/plugin-manager";
import { BUILTIN_PLUGIN_MODULES } from "@/modules/plugin/builtin";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { pluginDataRepository, pluginDataId } from "@/db/repositories/plugin-data-repository";
import { exportSaveJson, importSaveFile } from "@/modules/save";
import { sanitizePluginDataForExport } from "@/modules/plugin/plugin-migration";
import type { PluginModule, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let manager: PluginManager;

async function setupGame(): Promise<void> {
  await resetDatabase();
  world = testWorld();
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, {
    name: "测试玩家",
    startLocationId: world.locations[0].id,
    startingGold: 100,
  });
}

describe("插件升级数据迁移与存档脱敏 (Phase 2)", () => {
  beforeEach(async () => {
    await setupGame();
    manager = new PluginManager();
    await manager.init();
  });

  afterEach(async () => {
    for (const instance of manager.list()) {
      await manager.uninstall(instance.id);
    }
    delete BUILTIN_PLUGIN_MODULES["test-migration-v1"];
    delete BUILTIN_PLUGIN_MODULES["test-migration-v2"];
    delete BUILTIN_PLUGIN_MODULES["test-chain"];
    delete BUILTIN_PLUGIN_MODULES["test-redacted-default"];
    delete BUILTIN_PLUGIN_MODULES["test-redacted-custom"];
  });

  it("插件升级时自动执行数据版本迁移（v1 -> v2）", async () => {
    const PLUGIN_ID = "test.migration";

    const v1Module: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "数据迁移测试 v1",
        version: "1.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 1,
        entry: "builtin:test-migration-v1",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "included",
      },
      setup(api) {
        api.log.info("v1 setup");
      },
    };

    BUILTIN_PLUGIN_MODULES["test-migration-v1"] = v1Module;
    await manager.install(v1Module.manifest);
    await manager.enable(PLUGIN_ID);

    // 模拟 v1 在当前世界写入的数据
    const now = Date.now();
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "counter"),
      pluginId: PLUGIN_ID,
      key: "counter",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: 5,
      updatedAt: now,
    });
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "legacy_flag"),
      pluginId: PLUGIN_ID,
      key: "legacy_flag",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: true,
      updatedAt: now,
    });

    // 准备 v2 模块，声明 dataSchemaVersion: 2 并提供 migrateData
    const v2Module: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "数据迁移测试 v2",
        version: "2.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 2,
        entry: "builtin:test-migration-v2",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "included",
      },
      setup(api) {
        api.log.info("v2 setup");
      },
      migrateData: (values, ctx) => {
        expect(ctx.fromVersion).toBe(1);
        expect(ctx.toVersion).toBe(2);
        expect(ctx.worldId).toBe(world.id);
        return {
          counter: Number(values.counter) * 10,
          modern_status: values.legacy_flag === true ? "active" : "inactive",
          migrated_mark: true,
        };
      },
    };

    BUILTIN_PLUGIN_MODULES["test-migration-v2"] = v2Module;
    const upgradedInstance = await manager.install(v2Module.manifest);

    expect(upgradedInstance.manifest.version).toBe("2.0.0");
    expect(upgradedInstance.manifest.dataSchemaVersion).toBe(2);

    // 验证底层 pluginData 仓库
    const records = await pluginDataRepository.byWorldAndPlugin(world.id, PLUGIN_ID);
    const dataMap = new Map(records.map((r) => [r.key, r]));

    // 旧键 legacy_flag 必须被清除
    expect(dataMap.has("legacy_flag")).toBe(false);

    // 新数据校验
    const counterRecord = dataMap.get("counter")!;
    expect(counterRecord).toBeDefined();
    expect(counterRecord.value).toBe(50);
    expect(counterRecord.dataSchemaVersion).toBe(2);

    const statusRecord = dataMap.get("modern_status")!;
    expect(statusRecord).toBeDefined();
    expect(statusRecord.value).toBe("active");
    expect(statusRecord.dataSchemaVersion).toBe(2);

    const markRecord = dataMap.get("migrated_mark")!;
    expect(markRecord).toBeDefined();
    expect(markRecord.value).toBe(true);
    expect(markRecord.dataSchemaVersion).toBe(2);
  });

  it("插件升级多步链式迁移（v1 -> v2 -> v3）", async () => {
    const PLUGIN_ID = "test.chain";

    const v1Module: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "链式迁移 v1",
        version: "1.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 1,
        entry: "builtin:test-chain",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "included",
      },
      setup() {},
    };

    BUILTIN_PLUGIN_MODULES["test-chain"] = v1Module;
    await manager.install(v1Module.manifest);

    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "state"),
      pluginId: PLUGIN_ID,
      key: "state",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: "init",
      updatedAt: Date.now(),
    });

    // v3 模块提供从 1->2 和 2->3 的单步步骤
    const v3Module: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "链式迁移 v3",
        version: "3.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 3,
        entry: "builtin:test-chain",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "included",
      },
      setup() {},
      dataMigrators: [
        {
          fromVersion: 1,
          toVersion: 2,
          migrate: (values) => ({ ...values, state: `${values.state}->v2` }),
        },
        {
          fromVersion: 2,
          toVersion: 3,
          migrate: (values) => ({ ...values, state: `${values.state}->v3`, complete: true }),
        },
      ],
    };

    BUILTIN_PLUGIN_MODULES["test-chain"] = v3Module;
    await manager.install(v3Module.manifest);

    const records = await pluginDataRepository.byWorldAndPlugin(world.id, PLUGIN_ID);
    const map = new Map(records.map((r) => [r.key, r.value]));
    expect(map.get("state")).toBe("init->v2->v3");
    expect(map.get("complete")).toBe(true);

    const stateRec = records.find((r) => r.key === "state");
    expect(stateRec?.dataSchemaVersion).toBe(3);
  });

  it("缺少从旧版本到新版本的迁移步骤时升级被安全拦截并保留原数据", async () => {
    const PLUGIN_ID = "test.missing.migrator";

    const v1Module: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "测试缺迁移器",
        version: "1.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 1,
        entry: "builtin:test-chain",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "included",
      },
      setup() {},
    };

    BUILTIN_PLUGIN_MODULES["test-chain"] = v1Module;
    await manager.install(v1Module.manifest);

    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "precious"),
      pluginId: PLUGIN_ID,
      key: "precious",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: "keep-me-safe",
      updatedAt: Date.now(),
    });

    const v2ModuleWithoutMigrator: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "测试缺迁移器 v2",
        version: "2.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 2, // 递增了版本但未提供迁移函数
        entry: "builtin:test-chain",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "included",
      },
      setup() {},
    };

    BUILTIN_PLUGIN_MODULES["test-chain"] = v2ModuleWithoutMigrator;
    await expect(manager.install(v2ModuleWithoutMigrator.manifest)).rejects.toThrow(/缺少迁移器/);

    // 验证原数据完好无损
    const records = await pluginDataRepository.byWorldAndPlugin(world.id, PLUGIN_ID);
    expect(records).toHaveLength(1);
    expect(records[0].key).toBe("precious");
    expect(records[0].value).toBe("keep-me-safe");
    expect(records[0].dataSchemaVersion).toBe(1);
  });

  it("saveData: 'redacted' 策略提供默认安全脱敏导出，不泄漏密码/密钥并保留游戏数据", async () => {
    const PLUGIN_ID = "test.redacted.default";

    const module: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "默认脱敏测试",
        version: "1.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 1,
        entry: "builtin:test-redacted-default",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "redacted",
      },
      setup() {},
    };

    BUILTIN_PLUGIN_MODULES["test-redacted-default"] = module;
    await manager.install(module.manifest);
    await manager.enable(PLUGIN_ID);

    // 写入包含敏感键和游戏数据的状态
    const now = Date.now();
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "apiKey"),
      pluginId: PLUGIN_ID,
      key: "apiKey",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: "sk-sensitive-secret-token-12345",
      updatedAt: now,
    });
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "user_token"),
      pluginId: PLUGIN_ID,
      key: "user_token",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: "jwt.secret.auth.token",
      updatedAt: now,
    });
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "playerLevel"),
      pluginId: PLUGIN_ID,
      key: "playerLevel",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: 42,
      updatedAt: now,
    });
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "unlockedPerks"),
      pluginId: PLUGIN_ID,
      key: "unlockedPerks",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: ["fireball", "ice_blast"],
      updatedAt: now,
    });
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "nestedConfig"),
      pluginId: PLUGIN_ID,
      key: "nestedConfig",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: { publicName: "Player1", secretPassword: "superSecretPassword" },
      updatedAt: now,
    });

    // 导出存档
    const saveJson = await exportSaveJson(world.id, runtime.timelineId);

    // 绝对不应包含敏感明文！
    expect(saveJson.includes("sk-sensitive-secret-token-12345")).toBe(false);
    expect(saveJson.includes("jwt.secret.auth.token")).toBe(false);
    expect(saveJson.includes("superSecretPassword")).toBe(false);

    // 正常游戏数据必须被保留
    expect(saveJson.includes("playerLevel")).toBe(true);
    expect(saveJson.includes("42")).toBe(true);
    expect(saveJson.includes("unlockedPerks")).toBe(true);
    expect(saveJson.includes("fireball")).toBe(true);
    expect(saveJson.includes("[REDACTED]")).toBe(true);

    // 导入存档并验证恢复
    const imported = await importSaveFile(saveJson);
    const importedRecords = await pluginDataRepository.byWorldAndPlugin(imported.worldId, PLUGIN_ID);
    const importedMap = new Map(importedRecords.map((r) => [r.key, r.value]));

    expect(importedMap.get("playerLevel")).toBe(42);
    expect(importedMap.get("unlockedPerks")).toEqual(["fireball", "ice_blast"]);
    expect(importedMap.get("apiKey")).toBe("[REDACTED]");
    expect(importedMap.get("user_token")).toBe("[REDACTED]");
    expect(importedMap.get("nestedConfig")).toEqual({
      publicName: "Player1",
      secretPassword: "[REDACTED]",
    });
  });

  it("saveData: 'redacted' 策略支持插件自定义脱敏清洗器", async () => {
    const PLUGIN_ID = "test.redacted.custom";

    const customModule: PluginModule = {
      manifest: {
        id: PLUGIN_ID,
        name: "自定义脱敏测试",
        version: "1.0.0",
        engineRange: ">=0.1.0",
        schemaVersion: 1,
        dataSchemaVersion: 1,
        entry: "builtin:test-redacted-custom",
        permissions: ["storage:namespaced"],
        extensionPoints: [],
        saveData: "redacted",
      },
      setup(api) {
        // 通过 setup 里的 api 注册脱敏清洗器
        api.registerSaveRedactor((values) => {
          return {
            sanitizedRecipesCount: Array.isArray(values.recipes) ? values.recipes.length : 0,
            exportedRank: "Gold",
          };
        });
      },
    };

    BUILTIN_PLUGIN_MODULES["test-redacted-custom"] = customModule;
    await manager.install(customModule.manifest);
    await manager.enable(PLUGIN_ID);

    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "recipes"),
      pluginId: PLUGIN_ID,
      key: "recipes",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: ["potionA", "potionB", "elixirC"],
      updatedAt: Date.now(),
    });
    await pluginDataRepository.put({
      id: pluginDataId(world.id, PLUGIN_ID, "internalSecret"),
      pluginId: PLUGIN_ID,
      key: "internalSecret",
      worldId: world.id,
      dataSchemaVersion: 1,
      value: "should-not-appear",
      updatedAt: Date.now(),
    });

    const saveJson = await exportSaveJson(world.id, runtime.timelineId);
    expect(saveJson.includes("should-not-appear")).toBe(false);
    expect(saveJson.includes("sanitizedRecipesCount")).toBe(true);
    expect(saveJson.includes("Gold")).toBe(true);
  });
});

