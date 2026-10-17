import { describe, expect, it } from "vitest";
import { createPluginApi, PluginPermissionError } from "@/modules/plugin/plugin-api";
import { actionTypeRegistry } from "@/modules/engine/action-type-registry";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { formulaRegistry } from "@/modules/engine/formula/formula-registry";
import type { Disposable, PluginLogger } from "@/types";

const log: PluginLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe("PluginApi 权限与扩展点回滚", () => {
  it("未授权调用被拒绝（PluginPermissionError）", () => {
    const disposables: Disposable[] = [];
    const api = createPluginApi("p1", new Set(), log, (d) => disposables.push(d));
    expect(() =>
      api.registerActionType({ type: "x", label: "x", description: "", parameterSchema: { type: "object" }, execute: () => [] }),
    ).toThrow(PluginPermissionError);
    expect(() => api.storage).toThrow(PluginPermissionError);
  });

  it("授权后可注册，dispose 干净回滚", () => {
    const api = createPluginApi("p2", new Set(["actionType:register", "eventType:register", "formula:override"]), log, () => {});
    const actionDisposable = api.registerActionType({
      type: "plugin_test_action",
      label: "x",
      description: "",
      parameterSchema: { type: "object" },
      execute: () => [],
    });
    expect(actionTypeRegistry.has("plugin_test_action")).toBe(true);

    const eventDisposable = api.registerEventType({
      type: "PLUGIN:TEST_EVT",
      payloadSchema: { type: "object" },
      importance: "B",
      description: "",
    });
    expect(eventTypeRegistry.has("PLUGIN:TEST_EVT")).toBe(true);

    const before = formulaRegistry.getFormula("maxHp");
    const formulaDisposable = api.registerFormula({ name: "maxHp", expression: "1 + 1", overrideBuiltin: true });
    expect(formulaRegistry.getFormula("maxHp")).toBe("1 + 1");

    actionDisposable.dispose();
    eventDisposable.dispose();
    formulaDisposable.dispose();
    expect(actionTypeRegistry.has("plugin_test_action")).toBe(false);
    expect(eventTypeRegistry.has("PLUGIN:TEST_EVT")).toBe(false);
    expect(formulaRegistry.getFormula("maxHp")).toBe(before);
  });

  it("事件类型必须以 PLUGIN: 前缀", () => {
    const api = createPluginApi("p3", new Set(["eventType:register"]), log, () => {});
    expect(() =>
      api.registerEventType({ type: "OMEN", payloadSchema: { type: "object" }, importance: "A", description: "" }),
    ).toThrow(/PLUGIN:/);
  });
});
