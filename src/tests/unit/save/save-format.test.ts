import { describe, expect, it, afterEach } from "vitest";
import {
  listSaveMigrations,
  migrateSave,
  registerSaveMigration,
  unregisterSaveMigration,
  SAVE_FORMAT_VERSION,
} from "@/modules/save/save-format";

describe("存档格式迁移链", () => {
  afterEach(() => {
    unregisterSaveMigration("test:1-2");
  });

  it("内置 0→1 迁移补齐 formatVersion 与 meta", () => {
    const outcome = migrateSave({ formatVersion: 0, meta: {} });
    expect(outcome.ok).toBe(true);
    expect(outcome.applied).toContain("builtin:0-1");
    expect(outcome.save?.formatVersion).toBe(SAVE_FORMAT_VERSION);
    expect((outcome.save?.meta as Record<string, unknown>).engineVersion).toBeTruthy();
  });

  it("缺失 formatVersion 时按遗留格式（0）迁移", () => {
    const outcome = migrateSave({ meta: {} });
    expect(outcome.ok).toBe(true);
    expect(outcome.save?.formatVersion).toBe(SAVE_FORMAT_VERSION);
  });

  it("v1 插件命名空间把 dataSchemaVersion 和 values 作为普通键完整保留", () => {
    const legacyNamespace = { dataSchemaVersion: 7, values: { nested: 1 }, other: "keep-me" };
    const outcome = migrateSave({ formatVersion: 1, pluginData: { "test.plugin": legacyNamespace } });
    expect(outcome.ok).toBe(true);
    expect(outcome.save?.pluginData).toEqual({
      "test.plugin": { dataSchemaVersion: 1, values: legacyNamespace },
    });
  });

  it("高于当前支持的格式版本被拒绝并说明原因", () => {
    const outcome = migrateSave({ formatVersion: SAVE_FORMAT_VERSION + 5 });
    expect(outcome.ok).toBe(false);
    expect(outcome.errors.join("")).toContain("高于当前支持");
  });

  it("可注册 / 注销自定义迁移步骤", () => {
    const step = {
      id: "test:1-2",
      fromVersion: SAVE_FORMAT_VERSION,
      toVersion: SAVE_FORMAT_VERSION + 1,
      description: "测试",
      migrate: (s: Record<string, unknown>) => ({ ...s, touched: true }),
    };
    registerSaveMigration(step);
    expect(listSaveMigrations().some((s) => s.id === "test:1-2")).toBe(true);
    unregisterSaveMigration("test:1-2");
    expect(listSaveMigrations().some((s) => s.id === "test:1-2")).toBe(false);
  });
});
