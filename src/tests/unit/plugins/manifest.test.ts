import { describe, expect, it } from "vitest";
import { parseManifest, satisfies, compareVersions, parseVersion, validateEntry } from "@/modules/plugin/manifest";
import { exampleAlchemyPack } from "@/modules/plugin/builtin";

describe("插件 manifest 校验与 semver", () => {
  it("解析合法 manifest", () => {
    const result = parseManifest(exampleAlchemyPack.manifest);
    expect(result.ok).toBe(true);
    expect(result.manifest?.id).toBe("worldloom.example.alchemy-pack");
  });

  it("缺少必填字段被拒绝", () => {
    const result = parseManifest({ id: "x" });
    expect(result.ok).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("未知权限与未知扩展点被拒绝", () => {
    const base = { ...exampleAlchemyPack.manifest, permissions: ["not:a:permission"], extensionPoints: [{ kind: "nope", target: "t" }] };
    const result = parseManifest(base);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("未知权限"))).toBe(true);
    expect(result.errors.some((e) => e.includes("未知扩展点"))).toBe(true);
  });

  it("引擎版本不满足范围被拒绝", () => {
    const result = parseManifest({ ...exampleAlchemyPack.manifest, engineRange: ">=9.0.0 <10.0.0" });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("不满足"))).toBe(true);
  });

  it("敏感权限产生授权提示", () => {
    const result = parseManifest(exampleAlchemyPack.manifest);
    expect(result.warnings.some((w) => w.includes("敏感权限"))).toBe(true);
  });

  it("semver 范围判断", () => {
    expect(satisfies(">=0.1.0 <1.0.0", "0.1.0")).toBe(true);
    expect(satisfies(">=0.1.0 <1.0.0", "0.9.9")).toBe(true);
    expect(satisfies(">=0.1.0 <1.0.0", "1.0.0")).toBe(false);
    expect(satisfies("~0.1.0", "0.1.5")).toBe(true);
    expect(satisfies("~0.1.0", "0.2.0")).toBe(false);
  });

  it("版本比较", () => {
    expect(compareVersions(parseVersion("1.2.3")!, parseVersion("1.2.4")!)).toBeLessThan(0);
    expect(compareVersions(parseVersion("2.0.0")!, parseVersion("1.9.9")!)).toBeGreaterThan(0);
    expect(parseVersion("bad")).toBeNull();
  });

  it("dataSchemaVersion 校验与默认值", () => {
    const valid = parseManifest({ ...exampleAlchemyPack.manifest, dataSchemaVersion: 2 });
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.dataSchemaVersion).toBe(2);

    const defaultVal = parseManifest({ ...exampleAlchemyPack.manifest, dataSchemaVersion: undefined });
    expect(defaultVal.ok).toBe(true);
    expect(defaultVal.manifest?.dataSchemaVersion).toBe(1);

    const invalidZero = parseManifest({ ...exampleAlchemyPack.manifest, dataSchemaVersion: 0 });
    expect(invalidZero.ok).toBe(false);
    expect(invalidZero.errors.some((e) => e.includes("dataSchemaVersion"))).toBe(true);

    const invalidNegative = parseManifest({ ...exampleAlchemyPack.manifest, dataSchemaVersion: -1 });
    expect(invalidNegative.ok).toBe(false);

    const invalidFloat = parseManifest({ ...exampleAlchemyPack.manifest, dataSchemaVersion: 1.5 });
    expect(invalidFloat.ok).toBe(false);
  });

  it("外链插件主机白名单精准匹配与通配加固", () => {
    // 纯精确域名：github.io 不允许 evil.github.io
    const allowed = ["github.io", "*.trusted.org"];
    const exact = validateEntry("https://github.io/plugin.js", allowed);
    expect(exact.ok).toBe(true);

    const hijacked = validateEntry("https://evil.github.io/plugin.js", allowed);
    expect(hijacked.ok).toBe(false);
    expect(hijacked.error).toMatch(/不在插件主机白名单中/);

    // 显式通配域名：*.trusted.org 允许 sub.trusted.org
    const wildcard = validateEntry("https://sub.trusted.org/plugin.js", allowed);
    expect(wildcard.ok).toBe(true);
  });
});
