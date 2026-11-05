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

/** 插件 ID 格式：反向域名风格，小写字母开头，允许 a-z0-9 . _ -（禁止冒号：命名空间主键以冒号分隔） */
export const PLUGIN_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;

/** 内置模块入口格式 */
const BUILTIN_ENTRY_RE = /^builtin:[a-z0-9-]+$/;

/**
 * 外链插件沙箱模式**不支持**的扩展点 / 权限（P1-6 真沙箱的能力边界，fail-closed）：
 * - uiPanel / debugTab：需要传递活 Vue 组件，跨 realm 无法承载；
 * - memoryExtractor / questCondition：回调需要宿主状态读取器（函数），无法只靠 JSON 往返；
 * - aiProvider：适配器工厂会拿到含明文 API Key 的 AiConfig，等同于密钥外泄通道；
 * - actionType / eventType / saveMigrator：需要同步执行或就地修改权威状态，跨 realm 无法安全表达。
 */
export const EXTERNAL_UNSUPPORTED_KINDS: ReadonlySet<string> = new Set([
  "actionType",
  "eventType",
  "saveMigrator",
  "uiPanel",
  "debugTab",
  "memoryExtractor",
  "questCondition",
  "aiProvider",
]);

export const EXTERNAL_UNSUPPORTED_PERMISSIONS: ReadonlySet<string> = new Set([
  "actionType:register",
  "eventType:register",
  "saveMigrator:register",
  "uiPanel:register",
  "debugTab:register",
  "memoryExtractor:register",
  "questCondition:register",
  "aiProvider:register",
]);

/** 外链插件允许的扩展点 / 权限（可跨 realm 以声明式数据 + RPC 表达） */
export const EXTERNAL_SUPPORTED_KINDS: ReadonlySet<string> = new Set([
  "formula",
  "narrativeHook",
  "worldTemplate",
]);

export interface EntryCheck {
  ok: boolean;
  kind?: "builtin" | "external";
  url?: string;
  host?: string;
  error?: string;
}

/**
 * 入口校验：
 * - `builtin:<moduleId>`（必须与内置模块注册表匹配，由管理器解析；
 *   格式也要校验，避免 `builtin:` 后的任意串成为解析歧义点）
 * - `https://<host>/...`：必须命中主机白名单（精确或子域后缀）
 * 其余（http / data / javascript / 相对路径 / blob）一律拒绝。
 */
export function validateEntry(entry: unknown, allowedHosts: readonly string[] = []): EntryCheck {
  if (typeof entry !== "string" || !entry) return { ok: false, error: "entry 必须是非空字符串" };
  if (entry.startsWith("builtin:")) {
    if (!BUILTIN_ENTRY_RE.test(entry)) {
      return { ok: false, error: `内置入口格式非法：${entry}（应为 builtin:<module-id>）` };
    }
    return { ok: true, kind: "builtin" };
  }
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return { ok: false, error: `入口不是合法 URL：${entry}` };
  }
  if (url.protocol !== "https:") {
    return { ok: false, error: `外链插件只允许 https：${entry}` };
  }
  const host = url.hostname.toLowerCase();
  const PUBLIC_TENANT_SUFFIXES = new Set([
    "github.io",
    "gitlab.io",
    "vercel.app",
    "pages.dev",
    "netlify.app",
    "workers.dev",
    "onrender.com",
  ]);

  const allowed = allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
  const matched = allowed.some((h) => {
    if (host === h) return true;
    if (h.startsWith("*.")) {
      const suffix = h.slice(2);
      return host === suffix || host.endsWith(`.${suffix}`);
    }
    // 对已知公共多租户平台禁止全子域隐式通配，防止 evil.github.io 借 github.io 越权
    if (PUBLIC_TENANT_SUFFIXES.has(h)) {
      return false;
    }
    return host.endsWith(`.${h}`);
  });
  if (!matched) {
    return {
      ok: false,
      error: `主机 ${host} 不在插件主机白名单中（当前白名单${allowed.length > 0 ? `：${allowed.join("、")}` : "为空"}）；请在插件管理页先加入该主机`,
    };
  }
  return { ok: true, kind: "external", url: entry, host };
}

/** 依赖版本范围是否可解析（全部分比较符合法） */
export function isParseableRange(range: unknown): boolean {
  if (typeof range !== "string" || !range.trim()) return false;
  const comparators = range.trim().split(/\s+/).filter(Boolean);
  if (comparators.length === 0) return false;
  return comparators.every((c) => /^(>=|<=|>|<|=|\^|~)?\s*\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(c.trim()));
}

export const VALID_SAVE_DATA: ReadonlySet<string> = new Set(["included", "excluded", "redacted"]);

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

export interface ManifestParseOptions {
  /** 外链插件主机白名单（缺省为空 → 外链入口一律拒绝） */
  allowedHosts?: readonly string[];
  /** 外链执行模式；旧配置默认保持沙箱能力集。 */
  executionMode?: "sandbox" | "trusted-main";
}

export function parseManifest(
  raw: unknown,
  engineVersion = ENGINE_VERSION,
  options: ManifestParseOptions = {},
): ManifestParseResult {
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
  if (m.dataSchemaVersion !== undefined) {
    if (typeof m.dataSchemaVersion !== "number" || !Number.isInteger(m.dataSchemaVersion) || m.dataSchemaVersion < 1) {
      errors.push("dataSchemaVersion 必须是大于等于 1 的正整数");
    }
  }
  if (!Array.isArray(m.permissions)) errors.push("permissions 必须是数组");
  if (!Array.isArray(m.extensionPoints)) errors.push("extensionPoints 必须是数组");

  if (typeof m.id === "string" && m.id && !PLUGIN_ID_RE.test(m.id)) {
    errors.push(`插件 id 格式非法：${m.id}（小写字母开头，仅允许 a-z 0-9 . _ -，最长 64）`);
  }
  if (typeof m.version === "string" && !parseVersion(m.version)) {
    errors.push(`version 不是合法 semver：${m.version}`);
  }
  // saveData 策略必须落在枚举内（fail-closed：拼错 "redact" 不得静默按 included 处理）
  if (typeof m.saveData === "string" && !VALID_SAVE_DATA.has(m.saveData)) {
    errors.push(`saveData 非法：${m.saveData}（必须是 included / excluded / redacted）`);
  }

  // 入口：内置模块格式 或 https + 主机白名单
  const entryCheck = validateEntry(m.entry, options.allowedHosts ?? []);
  if (!entryCheck.ok) errors.push(entryCheck.error!);
  const isExternal = entryCheck.kind === "external";

  const permissions = Array.isArray(m.permissions) ? (m.permissions as unknown[]).filter((p): p is string => typeof p === "string") : [];
  const seenPermissions = new Set<string>();
  for (const permission of permissions) {
    if (!VALID_PERMISSIONS.has(permission)) {
      errors.push(`未知权限：${permission}`);
      continue;
    }
    if (seenPermissions.has(permission)) {
      warnings.push(`重复声明的权限已去重：${permission}`);
      continue;
    }
    seenPermissions.add(permission);
  }

  const extensionPoints: PluginManifest["extensionPoints"] = [];
  const seenPoints = new Set<string>();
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
      const key = `${p.kind}:${p.target}`;
      if (seenPoints.has(key)) {
        errors.push(`扩展点重复声明：${key}`);
        continue;
      }
      seenPoints.add(key);
      extensionPoints.push({ kind: p.kind as PluginExtensionPointKind, target: p.target });
    }
  }

  // 沙箱插件的能力边界：跨 realm 无法承载的回调在安装期拒绝。
  if (isExternal && (options.executionMode ?? "sandbox") === "sandbox") {
    for (const point of extensionPoints) {
      if (EXTERNAL_UNSUPPORTED_KINDS.has(point.kind)) {
        errors.push(
          `外链插件不支持扩展点 ${point.kind}：${point.target}（沙箱无法跨 realm 传递活对象；请改为内置插件）`,
        );
      }
    }
    for (const permission of permissions) {
      if (EXTERNAL_UNSUPPORTED_PERMISSIONS.has(permission)) {
        errors.push(`外链插件不支持权限 ${permission}（沙箱能力边界，见 docs/plugins.md）`);
      }
    }
    // 外链插件声明了支持的扩展点也必须真的实现，未命中的 kind 不允许出现在 manifest
    for (const point of extensionPoints) {
      if (!EXTERNAL_SUPPORTED_KINDS.has(point.kind)) {
        errors.push(`外链插件扩展点 ${point.kind} 不在支持清单内：${EXTERNAL_SUPPORTED_KINDS.size} 种可序列化扩展点见 docs/plugins.md`);
      }
    }
  }

  // 依赖与冲突：ID 格式 + 版本范围必须可解析
  const dependencies = (m.dependencies ?? {}) as Record<string, unknown>;
  if (m.dependencies !== undefined && (!m.dependencies || typeof m.dependencies !== "object" || Array.isArray(m.dependencies))) {
    errors.push("dependencies 必须是对象（id → semver 范围）");
  } else {
    for (const [depId, range] of Object.entries(dependencies)) {
      if (!PLUGIN_ID_RE.test(depId)) errors.push(`依赖的插件 id 格式非法：${depId}`);
      if (depId === m.id) errors.push(`插件不能依赖自己：${depId}`);
      if (!isParseableRange(range)) errors.push(`依赖 ${depId} 的版本范围无法解析：${String(range)}`);
    }
  }
  const conflicts = (m.conflicts ?? []) as unknown[];
  if (m.conflicts !== undefined && !Array.isArray(m.conflicts)) {
    errors.push("conflicts 必须是插件 id 数组");
  } else {
    for (const conflict of conflicts) {
      if (typeof conflict !== "string" || !PLUGIN_ID_RE.test(conflict)) {
        errors.push(`conflicts 中的插件 id 格式非法：${String(conflict)}`);
      }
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
    dataSchemaVersion: typeof m.dataSchemaVersion === "number" ? m.dataSchemaVersion : 1,
    entry: m.entry as string,
    permissions: [...seenPermissions] as PluginPermission[],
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
