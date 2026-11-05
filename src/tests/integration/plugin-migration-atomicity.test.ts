/**
 * P1-6 插件数据迁移原子性回归测试。
 *
 * 修前：`deleteMany` 先执行，随后才做「单条值体积」校验并构造新记录 ——
 * 校验失败时旧记录已被删除，插件数据整组丢失且无法恢复。
 * 修后：全部校验与记录构造前移到事务之前，delete + add 合并进单个
 * `readwrite` 事务，任一请求失败整体回滚。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executePluginDataMigration } from "@/modules/plugin/plugin-migration";
import { pluginDataId, pluginDataRepository } from "@/db/repositories/plugin-data-repository";
import { PLUGIN_DATA_LIMITS } from "@/modules/plugin/storage-limits";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { WorldId } from "@/types/common";
import type { PluginDataRecord } from "@/types/plugin";

const PLUGIN_ID = "test.atomic";
const WORLD_ID = "w-atomic" as WorldId;
const OTHER_WORLD = "w-other" as WorldId;

function record(key: string, value: unknown, worldId: WorldId | undefined, version = 1): PluginDataRecord {
  return {
    id: worldId ? pluginDataId(worldId, PLUGIN_ID, key) : `${PLUGIN_ID}:${key}`,
    pluginId: PLUGIN_ID,
    key,
    worldId,
    dataSchemaVersion: version,
    value,
    updatedAt: 1_700_000_000_000,
  };
}

async function seedWorldData(): Promise<PluginDataRecord[]> {
  const records = [record("hp", 10, WORLD_ID), record("inventory", ["剑", "盾"], WORLD_ID)];
  for (const item of records) await pluginDataRepository.put(item);
  return records;
}

async function currentRecords(): Promise<PluginDataRecord[]> {
  return (await pluginDataRepository.byPlugin(PLUGIN_ID)).sort((a, b) => a.key.localeCompare(b.key));
}

/** 记录迁移期间开启的 pluginData 写事务，用于断言「delete + add 只用了 1 个事务」 */
function spyOnTransactions(): Array<{ stores: string[]; mode: string }> {
  const calls: Array<{ stores: string[]; mode: string }> = [];
  const original = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    storeNames: string | string[],
    mode?: IDBTransactionMode,
  ) {
    const names = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
    calls.push({ stores: names, mode: mode ?? "readonly" });
    return original.call(this, storeNames as string | string[], mode);
  } as typeof IDBDatabase.prototype.transaction);
  return calls;
}

describe("插件数据迁移原子性（P1-6）", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("成功迁移：旧记录被替换为新版本记录，且 delete + add 只用一个 readwrite 事务", async () => {
    await seedWorldData();
    const calls = spyOnTransactions();

    const result = await executePluginDataMigration(PLUGIN_ID, 1, 2, [
      {
        fromVersion: 1,
        toVersion: 2,
        migrate: (values) => ({ ...values, migrated: true }),
      },
    ]);

    expect(result).toEqual({ migratedCount: 3, worldsAffected: 1 });
    const writes = calls.filter((call) => call.mode === "readwrite" && call.stores.includes("pluginData"));
    expect(writes).toHaveLength(1);

    const records = await currentRecords();
    expect(records.map((item) => item.key)).toEqual(["hp", "inventory", "migrated"]);
    expect(records.every((item) => item.dataSchemaVersion === 2)).toBe(true);
    expect(records.find((item) => item.key === "migrated")?.value).toBe(true);
    expect(records.find((item) => item.key === "hp")?.value).toBe(10);
  });

  it("迁移器抛错：旧记录完好（版本不变、条数不变）", async () => {
    const seeded = await seedWorldData();

    await expect(
      executePluginDataMigration(PLUGIN_ID, 1, 2, [
        {
          fromVersion: 1,
          toVersion: 2,
          migrate: () => {
            throw new Error("迁移器内部炸了");
          },
        },
      ]),
    ).rejects.toThrow(/迁移器内部炸了/);

    expect(await currentRecords()).toEqual(seeded);
  });

  it("关键回归：单条值超上限时抛错，旧记录不得被删除（修前会整组丢失）", async () => {
    const seeded = await seedWorldData();
    const oversized = "x".repeat(PLUGIN_DATA_LIMITS.maxValueBytes + 1);

    await expect(
      executePluginDataMigration(PLUGIN_ID, 1, 2, [
        {
          fromVersion: 1,
          toVersion: 2,
          migrate: (values) => ({ ...values, blob: oversized }),
        },
      ]),
    ).rejects.toThrow(/值体积超过单条上限/);

    expect(await currentRecords()).toEqual(seeded);
  });

  it("键数量超上限时抛错，旧记录不得被删除", async () => {
    const seeded = await seedWorldData();
    const tooManyKeys: Record<string, unknown> = {};
    for (let index = 0; index < PLUGIN_DATA_LIMITS.maxKeysPerPlugin + 1; index++) tooManyKeys[`k${index}`] = index;

    await expect(
      executePluginDataMigration(PLUGIN_ID, 1, 2, [
        { fromVersion: 1, toVersion: 2, migrate: () => tooManyKeys },
      ]),
    ).rejects.toThrow(/键数量/);

    expect(await currentRecords()).toEqual(seeded);
  });

  it("事务内写入失败（配额）→ 整体回滚，旧记录仍在", async () => {
    const seeded = await seedWorldData();

    const originalAdd = IDBObjectStore.prototype.add;
    let addCalls = 0;
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["add"]>
    ) {
      addCalls += 1;
      // 第二次 add 失败：此时 delete 请求已发出，必须随事务一起回滚
      if (addCalls === 2) throw new DOMException("配额不足", "QuotaExceededError");
      return originalAdd.apply(this, args);
    } as IDBObjectStore["add"]);

    await expect(
      executePluginDataMigration(PLUGIN_ID, 1, 2, [
        { fromVersion: 1, toVersion: 2, migrate: (values) => ({ ...values, extra: 1 }) },
      ]),
    ).rejects.toThrow();

    expect(addCalls).toBe(2);
    expect(await currentRecords()).toEqual(seeded);
  });

  it("按 worldId 分组：一个世界失败不影响其它世界已提交的迁移", async () => {
    await pluginDataRepository.put(record("a", 1, WORLD_ID));
    await pluginDataRepository.put(record("a", 2, OTHER_WORLD));

    let boom = false;
    await expect(
      executePluginDataMigration(PLUGIN_ID, 1, 2, [
        {
          fromVersion: 1,
          toVersion: 2,
          // 只改写值不新增键，便于按条数断言；处理到第二个世界分组时抛错
          migrate: (values) => {
            if (boom) throw new Error("第二组失败");
            boom = true;
            return { a: (values.a as number) + 100 };
          },
        },
      ]),
    ).rejects.toThrow(/第二组失败/);

    const records = await currentRecords();
    expect(records).toHaveLength(2);
    // 第一个分组已完整提交（旧记录删除 + 新记录写入），第二个分组保持原样
    const migrated = records.filter((item) => item.dataSchemaVersion === 2);
    const untouched = records.filter((item) => item.dataSchemaVersion === 1);
    expect(migrated).toHaveLength(1);
    expect(untouched).toHaveLength(1);
    expect(migrated[0].worldId).not.toBe(untouched[0].worldId);
    expect(migrated[0].value).toBe(101);
    expect(untouched[0].value).toBe(2);
  });

  it("降级迁移仍被拒绝（既有行为不变）", async () => {
    await seedWorldData();
    await expect(executePluginDataMigration(PLUGIN_ID, 2, 1)).rejects.toThrow(/不支持数据版本降级/);
  });

  it("版本相同或无数据时为无操作", async () => {
    expect(await executePluginDataMigration(PLUGIN_ID, 1, 1)).toEqual({ migratedCount: 0, worldsAffected: 0 });
    await seedWorldData();
    expect(await executePluginDataMigration("test.no-such-plugin", 1, 2)).toEqual({
      migratedCount: 0,
      worldsAffected: 0,
    });
  });
});
