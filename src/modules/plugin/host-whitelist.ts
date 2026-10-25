/**
 * 外链插件主机白名单（P1-6）：只有显式加入白名单的 https 主机才允许加载插件入口。
 *
 * 默认**为空**——即默认状态下无法安装任何外链插件（fail-closed），
 * 用户需要在插件管理页显式加入主机（并接受「完全信任」提示）后才能安装。
 * 白名单是本地偏好（localStorage），不进存档、不参与回滚。
 */

const STORAGE_KEY = "worldloom:plugin-hosts";

/** 域名/主机格式：字母数字与点横线，至少一个点（禁止端口、协议、路径） */
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** 规范化用户输入：接受完整 URL 或裸主机名；返回小写主机名，非法返回 null */
export function normalizeHost(input: string): string | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;
  let host = trimmed;
  if (host.includes("://")) {
    try {
      const url = new URL(host);
      if (url.protocol !== "https:") return null;
      host = url.hostname;
    } catch {
      return null;
    }
  }
  // 去掉可能的路径 / 端口
  host = host.split("/")[0].split(":")[0];
  return HOST_RE.test(host) ? host : null;
}

export function listAllowedHosts(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((h): h is string => typeof h === "string")
      .map((h) => normalizeHost(h))
      .filter((h): h is string => !!h);
  } catch {
    return [];
  }
}

/** 覆盖式写入（去重 + 规范化）；返回实际生效的白名单 */
export function setAllowedHosts(hosts: string[]): string[] {
  const normalized = [...new Set(hosts.map((h) => normalizeHost(h)).filter((h): h is string => !!h))];
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    /* localStorage 不可用时白名单保持本次会话内生效 */
  }
  return normalized;
}

export function addAllowedHost(host: string): string[] {
  const normalized = normalizeHost(host);
  if (!normalized) throw new Error(`主机格式非法：${host}（示例：plugins.example.com）`);
  return setAllowedHosts([...listAllowedHosts(), normalized]);
}

export function removeAllowedHost(host: string): string[] {
  return setAllowedHosts(listAllowedHosts().filter((h) => h !== normalizeHost(host)));
}
