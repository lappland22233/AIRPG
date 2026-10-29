// @vitest-environment happy-dom
/**
 * 插件加固（P1-6 / P2-13 / P2-14）：
 * - manifest 严格校验：id 格式、entry 白名单、saveData 枚举 fail-closed、依赖版本范围、重复扩展点；
 * - 外链插件的「完全信任」门禁与沙箱能力边界（跨 realm 无法承载的能力在安装期即拒绝）；
 * - 扩展点占用冲突检测；
 * - 沙箱协议信封校验（未知方法 / 超大载荷 / 方向伪造一律拒绝）。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { parseManifest, validateEntry, PLUGIN_ID_RE } from "@/modules/plugin/manifest";
import { parseVersion, satisfies } from "@/modules/plugin/manifest";
import { normalizeHost, setAllowedHosts, listAllowedHosts } from "@/modules/plugin/host-whitelist";
import {
  claimExtension,
  findExtensionConflicts,
  releaseExtensions,
  resetExtensionRegistry,
} from "@/modules/plugin/extension-registry";
import { isSandboxEnvelope, payloadSize, validateEnvelope, SANDBOX_PROTOCOL } from "@/modules/plugin/sandbox-bridge";
import { buildSandboxDocument } from "@/modules/plugin/sandbox-document";
import { PluginManager } from "@/modules/plugin/plugin-manager";
import { resetDatabase } from "@/tests/helpers/engine-test-utils";
import type { PluginManifest } from "@/types";

const baseManifest = (overrides: Partial<Record<string, unknown>> = {}): Record<string, unknown> => ({
  id: "com.example.pack",
  name: "示例插件",
  version: "1.0.0",
  engineRange: ">=0.1.0",
  schemaVersion: 1,
  entry: "builtin:example-alchemy-pack",
  permissions: ["actionType:register"],
  extensionPoints: [{ kind: "actionType", target: "brew_potion" }],
  saveData: "included",
  ...overrides,
});

describe("manifest 严格校验（P2-13/P2-14）", () => {
  it("id 格式：小写字母开头，禁止冒号 / 大写 / 空", () => {
    expect(PLUGIN_ID_RE.test("com.example.pack")).toBe(true);
    expect(PLUGIN_ID_RE.test("example-pack_2")).toBe(true);
    expect(parseManifest(baseManifest({ id: "Bad:Id" })).ok).toBe(false);
    expect(parseManifest(baseManifest({ id: "Example" })).ok).toBe(false);
    expect(parseManifest(baseManifest({ id: "" })).ok).toBe(false);
  });

  it("saveData 必须落在枚举内（fail-closed：拼错不得静默按 included 处理）", () => {
    const bad = parseManifest(baseManifest({ saveData: "redact" }));
    expect(bad.ok).toBe(false);
    expect(bad.errors.join("；")).toMatch(/saveData 非法/);
    expect(parseManifest(baseManifest({ saveData: "redacted" })).ok).toBe(true);
  });

  it("entry：内置格式或 https + 主机白名单；http / 相对路径一律拒绝", () => {
    expect(validateEntry("builtin:example-alchemy-pack").ok).toBe(true);
    expect(validateEntry("builtin:Bad_Module").ok).toBe(false);
    expect(validateEntry("https://plugins.example.com/a.js", ["plugins.example.com"]).ok).toBe(true);
    expect(validateEntry("https://cdn.plugins.example.com/a.js", ["plugins.example.com"]).ok).toBe(true);
    expect(validateEntry("https://evil.example.com/a.js", ["plugins.example.com"]).ok).toBe(false);
    expect(validateEntry("http://plugins.example.com/a.js", ["plugins.example.com"]).ok).toBe(false);
    expect(validateEntry("./local.js", ["plugins.example.com"]).ok).toBe(false);
    expect(validateEntry("data:text/javascript,alert(1)").ok).toBe(false);
    // 白名单为空 → 外链入口一律拒绝
    expect(validateEntry("https://plugins.example.com/a.js", []).ok).toBe(false);
  });

  it("依赖：ID 格式 + 版本范围可解析；自依赖与非法范围被拒", () => {
    expect(parseManifest(baseManifest({ dependencies: { "com.example.dep": "^1.2.0" } })).ok).toBe(true);
    expect(parseManifest(baseManifest({ dependencies: { "com.example.dep": "next" } })).ok).toBe(false);
    expect(parseManifest(baseManifest({ dependencies: { "com.example.pack": "^1.0.0" } })).ok).toBe(false);
    expect(parseManifest(baseManifest({ dependencies: { "Bad Dep": "^1.0.0" } })).ok).toBe(false);
  });

  it("扩展点：同 kind+target 重复声明被拒；权限重复只告警并去重", () => {
    const dup = parseManifest(
      baseManifest({
        extensionPoints: [
          { kind: "formula", target: "damage" },
          { kind: "formula", target: "damage" },
        ],
      }),
    );
    expect(dup.ok).toBe(false);
    expect(dup.errors.join("；")).toMatch(/重复声明/);

    const dupPerm = parseManifest(baseManifest({ permissions: ["formula:override", "formula:override"] }));
    expect(dupPerm.ok).toBe(true);
    expect(dupPerm.manifest!.permissions).toEqual(["formula:override"]);
    expect(dupPerm.warnings.join("；")).toMatch(/重复声明的权限/);
  });

  it("外链插件的能力边界：uiPanel / aiProvider 等跨 realm 能力在安装期即拒绝", () => {
    setAllowedHosts(["plugins.example.com"]);
    const manifest = baseManifest({
      entry: "https://plugins.example.com/plugin.js",
      permissions: ["uiPanel:register"],
      extensionPoints: [{ kind: "uiPanel", target: "panel-1" }],
    });
    const result = parseManifest(manifest, "1.0.0", { allowedHosts: listAllowedHosts() });
    expect(result.ok).toBe(false);
    const text = result.errors.join("；");
    expect(text).toMatch(/不支持扩展点 uiPanel/);
    expect(text).toMatch(/不支持权限 uiPanel:register/);
  });

  it.each(["actionType", "eventType", "saveMigrator"])("沙箱安装时拒绝无法实现的 %s 扩展点", (kind) => {
    const result = parseManifest(baseManifest({
      entry: "https://plugins.example.com/plugin.js",
      permissions: [],
      extensionPoints: [{ kind, target: "test" }],
    }), "1.0.0", { allowedHosts: ["plugins.example.com"] });
    expect(result.ok).toBe(false);
    expect(result.errors.join("；")).toContain(`不支持扩展点 ${kind}`);
  });

  it("可信主页面模式支持全部扩展点种类", () => {
    const points = [
      "actionType", "eventType", "formula", "questCondition", "narrativeHook", "memoryExtractor",
      "aiProvider", "uiPanel", "worldTemplate", "debugTab", "saveMigrator",
    ].map((kind) => ({ kind, target: `${kind}-target` }));
    const result = parseManifest(baseManifest({
      entry: "https://plugins.example.com/plugin.js",
      extensionPoints: points,
      permissions: ["actionType:register", "eventType:register", "formula:override", "questCondition:register", "narrativeHook:register", "memoryExtractor:register", "aiProvider:register", "uiPanel:register", "worldTemplate:register", "debugTab:register", "saveMigrator:register"],
    }), "1.0.0", { allowedHosts: ["plugins.example.com"], executionMode: "trusted-main" });
    expect(result.ok).toBe(true);
  });

  it("srcdoc 通过普通外部脚本加载 bootstrap，属性转义入口数据", () => {
    const document = buildSandboxDocument("channel-\"<x>", "https://plugins.example.com/a.js?x=\"&y=<z>");
    expect(document).toContain("<script src=");
    expect(document).not.toContain('<script type="module"');
    expect(document).toContain("&quot;");
    expect(document).toContain("&lt;");
  });
});

describe("主机白名单", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("规范化：接受裸主机与完整 URL，拒绝 http / 非法域名", () => {
    expect(normalizeHost("Plugins.Example.com")).toBe("plugins.example.com");
    expect(normalizeHost("https://plugins.example.com/foo")).toBe("plugins.example.com");
    expect(normalizeHost("plugins.example.com:8443")).toBe("plugins.example.com");
    expect(normalizeHost("http://plugins.example.com")).toBeNull();
    expect(normalizeHost("localhost")).toBeNull();
    expect(normalizeHost("")).toBeNull();
  });

  it("写入去重且持久化到本地偏好", () => {
    setAllowedHosts(["a.example.com", "A.example.com", "https://b.example.com/x"]);
    expect(listAllowedHosts()).toEqual(["a.example.com", "b.example.com"]);
  });
});

describe("扩展点冲突检测（P2-14）", () => {
  beforeEach(() => {
    resetExtensionRegistry();
  });

  it("同一 kind+target 只允许一个来源；不同来源冲突被识别", () => {
    expect(claimExtension("plugin-a", "formula", "damage").ok).toBe(true);
    const second = claimExtension("plugin-b", "formula", "damage");
    expect(second.ok).toBe(false);
    expect(second.ok === false && second.owner).toBe("plugin-a");
    expect(findExtensionConflicts("plugin-b", [{ kind: "formula", target: "damage" }])).toEqual([
      { kind: "formula", target: "damage", owner: "plugin-a" },
    ]);
    // 同一插件的重复登记不算冲突（由领域注册表决定覆盖语义）
    expect(claimExtension("plugin-a", "formula", "damage").ok).toBe(true);
    releaseExtensions("plugin-a");
    expect(findExtensionConflicts("plugin-b", [{ kind: "formula", target: "damage" }])).toEqual([]);
  });
});

describe("沙箱协议信封校验（P1-6）", () => {
  const envelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    protocol: SANDBOX_PROTOCOL,
    channel: "sbx-1",
    from: "sandbox",
    kind: "request",
    id: 1,
    method: "register",
    params: { kind: "formula", target: "damage", descriptor: {} },
    ...overrides,
  });

  it("结构校验：协议 / 通道 / 方向 / kind / id / method 缺一不可", () => {
    expect(isSandboxEnvelope(envelope())).toBe(true);
    expect(isSandboxEnvelope(envelope({ protocol: "worldloom-plugin-sandbox/0" }))).toBe(false);
    expect(isSandboxEnvelope(envelope({ channel: "" }))).toBe(false);
    expect(isSandboxEnvelope(envelope({ from: "external" }))).toBe(false);
    expect(isSandboxEnvelope(envelope({ kind: "reply" }))).toBe(false); // reply 缺 ok
    expect(isSandboxEnvelope(envelope({ id: Number.NaN }))).toBe(false);
  });

  it("方法白名单与方向：未知方法与伪造方向被拒", () => {
    expect(validateEnvelope(envelope() as never, "host").ok).toBe(true);
    const unknown = validateEnvelope(envelope({ method: "engine.writeState" }) as never, "host");
    expect(unknown.ok).toBe(false);
    expect(unknown.error).toMatch(/未知或未授权的方法/);
    // 声称自己是 host 的消息不能当沙箱请求处理
    const spoofed = validateEnvelope(envelope({ from: "host" }) as never, "host");
    expect(spoofed.ok).toBe(false);
  });

  it("载荷上限：超限请求被拒", () => {
    const big = validateEnvelope(envelope({ params: { blob: "x".repeat(1000) } }) as never, "host", 100);
    expect(big.ok).toBe(false);
    expect(big.error).toMatch(/载荷过大/);
    expect(payloadSize({ a: 1 })).toBeGreaterThan(0);
    expect(payloadSize(undefined)).toBe(0);
  });
});

describe("外链插件安装门禁（P1-6）", () => {
  beforeEach(async () => {
    await resetDatabase();
    localStorage.clear();
    setAllowedHosts(["plugins.example.com"]);
  });

  it("白名单放行的外链插件仍需「完全信任」确认", async () => {
    const manager = new PluginManager();
    const external: PluginManifest = {
      id: "com.example.external",
      name: "外链示例",
      version: "1.0.0",
      engineRange: ">=0.1.0",
      schemaVersion: 1,
      entry: "https://plugins.example.com/plugin.js",
      permissions: ["narrativeHook:register"],
      extensionPoints: [{ kind: "narrativeHook", target: "hook-1" }],
      saveData: "included",
    };
    await expect(manager.install(external)).rejects.toThrow(/信任确认/);
    // 确认后可以安装（此处只装不启用：启用需要真实浏览器 iframe 环境）
    const instance = await manager.install(external, { trusted: true });
    expect(instance.source).toBe("external");
    expect(instance.executionMode).toBe("sandbox");
    expect(instance.trustedApproval).toMatchObject({ entry: external.entry, version: external.version });
    // 敏感权限默认不授予（narrativeHook:register 非敏感 → 默认授予）
    expect(instance.grantedPermissions).toEqual(["narrativeHook:register"]);
    const nextVersion = { ...external, version: "2.0.0" };
    await expect(manager.install(nextVersion)).rejects.toThrow(/信任确认/);
    expect(manager.get(external.id)?.manifest.version).toBe("1.0.0");
    const upgraded = await manager.install(nextVersion, { trusted: true });
    expect(upgraded.trustedApproval).toMatchObject({ entry: external.entry, version: "2.0.0" });
  });
});

describe("版本范围解析", () => {
  it("semver 比较与范围判断", () => {
    expect(parseVersion("1.2.3")).toMatchObject({ major: 1, minor: 2, patch: 3 });
    expect(parseVersion("1.2")).toBeNull();
    expect(satisfies(">=1.0.0 <2.0.0", "1.5.0")).toBe(true);
    expect(satisfies("^1.2.0", "1.9.9")).toBe(true);
    expect(satisfies("^1.2.0", "2.0.0")).toBe(false);
    expect(satisfies("~1.2.0", "1.3.0")).toBe(false);
    expect(satisfies("next", "1.0.0")).toBe(false);
  });
});
