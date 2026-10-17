/**
 * 插件 manifest 解析与校验：必填字段、权限合法性、扩展点合法性、semver 与引擎兼容性。
 */

import type { PluginExtensionPointKind, PluginManifest, PluginPermission } from "@/types";
import { SENSITIVE_PERMISSIONS } from "@/types";
import { ENGINE_VERSION } from "@/modules/save/save-format";

export const VALID_PERMISSIONS: ReadonlySet<string> = new Set<PluginPermission>([
  "actionType:register",
  "eventType:register",
  "formula:override",
  "questCondition:register",
  "narrativeHook:register",
  "memoryExtractor:register",
  "aiProvider:register",
  "uiPanel:register",
  "worldTemplate:register",
  "debugTab:register",
  "saveMigrator:register",
  "memory:read",
  "memory:write",
  "ai:invoke",
  "storage:namespaced",
]);

export const VALID_EXTENSION_KINDS: ReadonlySet<string> = new Set<PluginExtensionPointKind>([
  "actionType",
  "eventType",
  "formula",
  "questCondition",
  "narrativeHook",
  "memoryExtractor",
  "aiProvider",
  "uiPanel",
  "worldTemplate",
  "debugTab",
  "saveMigrator",
]);

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

export function parseVersion(version: string): ParsedVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] };
}

export function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  // 有预发布 < 无预发布
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && b.prerelease) return 1;
  return 0;
}

function satisfiesComparator(version: ParsedVersion, comparator: string): boolean {
  const match = /^(>=|<=|>|<|=|\^|~)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(comparator.trim());
  if (!match) return false;
  const op = match[1] ?? "=";
  const target = parseVersion(match[2]);
  if (!target) return false;
  const cmp = compareVersions(version, target);
  switch (op) {
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "=":
      return cmp === 0;
    case "^": {
      const upper: ParsedVersion = { major: target.major + 1, minor: 0, patch: 0 };
      return cmp >= 0 && compareVersions(version, upper) < 0;
    }
    case "~": {
      const upper: ParsedVersion = { major: target.major, minor: target.minor + 1, patch: 0 };
      return cmp >= 0 && compareVersions(version, upper) < 0;
    }
    default:
      return false;
  }
}

/** semver 范围判断（支持空格分隔的多比较符、^、~、精确） */
export function satisfies(range: string, version: string): boolean {
  const parsed = parseVersion(version);
  if (!parsed) return false;
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) return true;
  return comparators.every((c) => satisfiesComparator(parsed, c));
}

export interface ManifestParseResult {
  ok: boolean;
  manifest?: PluginManifest;
  errors: string[];
  warnings: string[];
}

export function parseManifest(raw: unknown, engineVersion = ENGINE_VERSION): ManifestParseResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["manifest 必须是 JSON 对象"], warnings };
  }
  const m = raw as Record<string, unknown>;

  for (const field of ["id", "name", "version", "engineRange", "entry", "saveData"]) {
    if (typeof m[field] !== "string" || !(m[field] as string)) errors.push(`缺少或将字段类型错误：${field}`);
  }
  if (typeof m.schemaVersion !== "number") errors.push("缺少或将字段类型错误：schemaVersion");
  if (!Array.isArray(m.permissions)) errors.push("permissions 必须是数组");
  if (!Array.isArray(m.extensionPoints)) errors.push("extensionPoints 必须是数组");

  if (typeof m.version === "string" && !parseVersion(m.version)) {
    errors.push(`version 不是合法 semver：${m.version}`);
  }

  const permissions = Array.isArray(m.permissions) ? (m.permissions as unknown[]).filter((p): p is string => typeof p === "string") : [];
  for (const permission of permissions) {
    if (!VALID_PERMISSIONS.has(permission)) errors.push(`未知权限：${permission}`);
  }

  const extensionPoints: PluginManifest["extensionPoints"] = [];
  if (Array.isArray(m.extensionPoints)) {
    for (const point of m.extensionPoints as unknown[]) {
      if (!point || typeof point !== "object") {
        errors.push("extensionPoints 元素必须是对象");
        continue;
      }
      const p = point as Record<string, unknown>;
      if (typeof p.kind !== "string" || !VALID_EXTENSION_KINDS.has(p.kind)) {
        errors.push(`未知扩展点类型：${String(p.kind)}`);
        continue;
      }
      if (typeof p.target !== "string" || !p.target) {
        errors.push(`扩展点 ${p.kind} 缺少 target`);
        continue;
      }
      extensionPoints.push({ kind: p.kind as PluginExtensionPointKind, target: p.target });
    }
  }

  // 引擎兼容性
  if (typeof m.engineRange === "string" && typeof m.version === "string") {
    if (!satisfies(m.engineRange, engineVersion)) {
      errors.push(`引擎版本 ${engineVersion} 不满足插件要求的范围 ${m.engineRange}`);
    }
  }

  // 敏感权限提示
  for (const permission of permissions) {
    if (SENSITIVE_PERMISSIONS.has(permission as PluginPermission)) {
      warnings.push(`敏感权限需用户显式授权：${permission}`);
    }
  }

  if (errors.length > 0) return { ok: false, errors, warnings };

  const manifest: PluginManifest = {
    id: m.id as string,
    name: m.name as string,
    version: m.version as string,
    engineRange: m.engineRange as string,
    schemaVersion: m.schemaVersion as number,
    entry: m.entry as string,
    permissions: permissions as PluginPermission[],
    extensionPoints,
    saveData: m.saveData as PluginManifest["saveData"],
    dependencies: (m.dependencies as Record<string, string>) ?? {},
    conflicts: (m.conflicts as string[]) ?? [],
    description: m.description as string | undefined,
    author: m.author as string | undefined,
    homepage: m.homepage as string | undefined,
  };
  return { ok: true, manifest, errors, warnings };
}
