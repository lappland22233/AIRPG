import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginManager } from "@/modules/plugin/plugin-manager";
import { BUILTIN_PLUGIN_MODULES } from "@/modules/plugin/builtin";
import { resetExtensionRegistry } from "@/modules/plugin/extension-registry";
import { PLUGIN_DATA_LIMITS } from "@/modules/plugin/storage-limits";
import { createPluginStorage } from "@/modules/plugin/plugin-storage";
import { actionTypeRegistry } from "@/modules/engine/action-type-registry";
import { pluginDataId, pluginDataRepository, legacyPluginDataId } from "@/db/repositories/plugin-data-repository";
import { pluginInstancesRepository } from "@/db/repositories/plugin-instances-repository";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { PluginDataRecord, PluginModule, PluginStorage } from "@/types/plugin";

const pluginId = "test.atomic.upgrade";
const entry = "atomic-upgrade";
const worldA = "world-a";
const worldB = "world-b";
const originalAction = "test_atomic_original";
const nextAction = "test_atomic_next";

function moduleFor(version: 1 | 2, overrides: Partial<Pick<PluginModule, "setup" | "migrateData" | "teardown">> = {}): PluginModule {
  const action = version === 1 ? originalAction : nextAction;
  return {
    manifest: {
      id: pluginId, name: "原子升级测试", version: `${version}.0.0`, engineRange: ">=0.1.0", schemaVersion: 1,
      dataSchemaVersion: version, entry: `builtin:${entry}`, permissions: ["actionType:register", "storage:namespaced", "uiPanel:register"],
      extensionPoints: [{ kind: "actionType", target: action }], saveData: "included",
    },
    async setup(api) {
      api.registerActionType({
        type: action, label: action, description: "", parameterSchema: { type: "object" }, execute: () => [],
      });
      await overrides.setup?.(api);
    },
    teardown: overrides.teardown,
    migrateData: overrides.migrateData ?? (version === 2 ? (values) => ({ ...values, migrated: true }) : undefined),
  };
}

function data(worldId: string | undefined, value: number): PluginDataRecord {
  return {
    id: worldId ? pluginDataId(worldId, pluginId, "counter") : legacyPluginDataId(pluginId, "counter"),
    pluginId, worldId, key: "counter", value, updatedAt: 1,
    // Old global records lack an explicit schema version.
    ...(worldId ? { dataSchemaVersion: 1 } : {}),
  };
}

async function setupOld(manager: PluginManager, original = moduleFor(1)) {
  await pluginDataRepository.putMany([data(undefined, 0), data(worldA, 10), data(worldB, 20)]);
  BUILTIN_PLUGIN_MODULES[entry] = original;
  await manager.install(original.manifest);
  await manager.setPermission(pluginId, "uiPanel:register", true, { confirmed: true });
  await manager.enable(pluginId);
  return { data: await pluginDataRepository.byPlugin(pluginId), instance: await pluginInstancesRepository.get(pluginId) };
}

function assertOldRuntime(manager: PluginManager) {
  expect(manager.get(pluginId)?.manifest.version).toBe("1.0.0");
  expect(manager.get(pluginId)?.status).toBe("enabled");
  expect(manager.get(pluginId)?.grantedPermissions).toContain("uiPanel:register");
  expect(actionTypeRegistry.has(originalAction)).toBe(true);
  expect(actionTypeRegistry.has(nextAction)).toBe(false);
}

describe("插件跨世界原子升级", () => {
  beforeEach(async () => { await resetDatabase(); });
  afterEach(() => {
    vi.restoreAllMocks();
    actionTypeRegistry.unregister(originalAction);
    actionTypeRegistry.unregister(nextAction);
    resetExtensionRegistry();
    delete BUILTIN_PLUGIN_MODULES[entry];
  });

  it("后续世界迁移器抛错时，前面世界、旧全局数据、清单和权限均保留", async () => {
    const manager = new PluginManager();
    const baseline = await setupOld(manager);
    const seen: Array<string | undefined> = [];
    const next = moduleFor(2, { migrateData: async (values, { worldId }) => {
      seen.push(worldId);
      if (worldId === worldB) throw new Error("第二个世界无法迁移");
      return { ...values, migrated: true };
    } });
    BUILTIN_PLUGIN_MODULES[entry] = next;

    await expect(manager.install(next.manifest)).rejects.toThrow("第二个世界无法迁移");
    expect(seen).toContain(worldA);
    expect(await pluginDataRepository.byPlugin(pluginId)).toEqual(baseline.data);
    expect(await pluginInstancesRepository.get(pluginId)).toEqual(baseline.instance);
    assertOldRuntime(manager);
  });

  it("IndexedDB 真实的异步主键约束失败会回滚所有数据和清单", async () => {
    const manager = new PluginManager();
    const baseline = await setupOld(manager);
    const next = moduleFor(2);
    BUILTIN_PLUGIN_MODULES[entry] = next;
    const add = IDBObjectStore.prototype.add;
    let insertedDuplicate = false;
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (this: IDBObjectStore, value, key) {
      const request = add.call(this, value, key);
      if (this.name === "pluginData" && !insertedDuplicate) {
        insertedDuplicate = true;
        add.call(this, value, key);
      }
      return request;
    });

    await expect(manager.install(next.manifest)).rejects.toThrow();
    expect(insertedDuplicate).toBe(true);
    expect(await pluginDataRepository.byPlugin(pluginId)).toEqual(baseline.data);
    expect(await pluginInstancesRepository.get(pluginId)).toEqual(baseline.instance);
    assertOldRuntime(manager);
  });

  it("准备过程中另一会话写入时拒绝覆盖，旧插件保留，可按最新数据重试", async () => {
    const manager = new PluginManager();
    const baseline = await setupOld(manager);
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { resume = resolve; });
    const migrateData = vi.fn(async (values: Record<string, unknown>) => {
      await waiting;
      return { ...values, migrated: true };
    });
    const next = moduleFor(2, { migrateData });
    BUILTIN_PLUGIN_MODULES[entry] = next;
    const pending = manager.install(next.manifest);
    const rejected = expect(pending).rejects.toThrow(/已被修改/);
    await vi.waitFor(() => {
      expect(migrateData).toHaveBeenCalled();
      expect(actionTypeRegistry.has(originalAction)).toBe(true);
    });
    const storage = createPluginStorage(pluginId, () => 1, baseline.instance!.manifest).forWorld(worldA);
    await storage.set("counter", 42);
    resume();
    await rejected;
    assertOldRuntime(manager);
    expect((await pluginDataRepository.get(data(worldA, 0).id))?.value).toBe(42);
    expect(await pluginInstancesRepository.get(pluginId)).toEqual(baseline.instance);

    await expect(manager.install(next.manifest)).resolves.toMatchObject({ status: "enabled", manifest: { version: "2.0.0" } });
    expect((await pluginDataRepository.get(data(worldA, 0).id))?.value).toBe(42);
    expect((await pluginDataRepository.byPlugin(pluginId)).every((item) => item.dataSchemaVersion === 2)).toBe(true);
    await expect(storage.set("counter", 77)).rejects.toThrow(/旧插件不能再写入/);
  });

  it("新版 setup 失败时丢弃暂存写入，恢复旧扩展而不重复应用旧 setup 写入", async () => {
    const manager = new PluginManager();
    const baseline = await setupOld(manager, moduleFor(1, { async setup(api) {
      const storage = api.storage.forWorld(worldA);
      await storage.set("counter", (await storage.get<number>("counter") ?? 0) + 1);
    } }));
    const next = moduleFor(2, { async setup(api) {
      await api.storage.forWorld(worldA).set("candidate-only", true);
      throw new Error("新版初始化失败");
    } });
    BUILTIN_PLUGIN_MODULES[entry] = next;
    await expect(manager.install(next.manifest)).rejects.toThrow("新版初始化失败");

    assertOldRuntime(manager);
    expect(await pluginDataRepository.byPlugin(pluginId)).toEqual(baseline.data);
    expect(await pluginInstancesRepository.get(pluginId)).toEqual(baseline.instance);
  });

  it("累计 setup 的写入仍遵守目标世界的聚合配额", async () => {
    const manager = new PluginManager();
    const baseline = await setupOld(manager);
    const next = moduleFor(2, { async setup(api) {
      const storage = api.storage.forWorld(worldB);
      for (let index = 0; index <= PLUGIN_DATA_LIMITS.maxKeysPerPlugin; index++) {
        await storage.set(`candidate-${index}`, index);
      }
    } });
    BUILTIN_PLUGIN_MODULES[entry] = next;
    await expect(manager.install(next.manifest)).rejects.toThrow(/存档导入限额/);
    assertOldRuntime(manager);
    expect(await pluginDataRepository.byPlugin(pluginId)).toEqual(baseline.data);
    expect(await pluginInstancesRepository.get(pluginId)).toEqual(baseline.instance);
  });

  it("成功升级一次提交各世界、旧全局和初始化写入，旧标签页不能覆盖清单", async () => {
    const manager = new PluginManager();
    let previousStorage!: PluginStorage;
    await setupOld(manager, moduleFor(1, {
      setup(api) { previousStorage = api.storage.forWorld(worldB); },
      async teardown() { await previousStorage.set("late-teardown", true); },
    }));
    const stale = new PluginManager();
    await stale.init();
    const next = moduleFor(2, { async setup(api) {
      const storage = api.storage.forWorld(worldB);
      expect(await storage.get("migrated")).toBe(true);
      await storage.set("setup-value", 7);
    } });
    BUILTIN_PLUGIN_MODULES[entry] = next;
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
    const upgraded = await manager.install(next.manifest);
    expect(transaction.mock.calls.filter(([stores, mode]) =>
      mode === "readwrite" && Array.isArray(stores) && stores.includes("plugins") && stores.includes("pluginData"),
    )).toHaveLength(1);
    expect(upgraded.grantedPermissions).not.toContain("uiPanel:register");
    expect(actionTypeRegistry.has(originalAction)).toBe(false);
    expect(actionTypeRegistry.has(nextAction)).toBe(true);
    expect((await pluginDataRepository.legacyByPlugin(pluginId)).map((record) => record.dataSchemaVersion)).toEqual([2, 2]);
    expect(await pluginDataRepository.get(pluginDataId(worldB, pluginId, "late-teardown"))).toBeUndefined();
    expect(await pluginDataRepository.get(pluginDataId(worldB, pluginId, "setup-value"))).toMatchObject({ value: 7, dataSchemaVersion: 2 });
    const migrated = await pluginDataRepository.byPlugin(pluginId);

    await expect(stale.disable(pluginId)).rejects.toThrow(/其他会话/);
    await expect(stale.setPermission(pluginId, "uiPanel:register", false)).rejects.toThrow(/其他会话/);
    await expect(stale.uninstall(pluginId)).rejects.toThrow(/其他会话/);
    expect(await pluginInstancesRepository.get(pluginId)).toEqual(upgraded);
    expect(await pluginDataRepository.byPlugin(pluginId)).toEqual(migrated);
  });
});
