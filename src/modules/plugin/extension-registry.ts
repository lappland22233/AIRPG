/**
 * 扩展点占用登记表（P1-6 / P2-14）：
 * 记录「哪个插件注册了哪个扩展点目标」，用于
 * 1) 安装/启用时的冲突检测（同一 kind+target 只允许一个来源）；
 * 2) 插件诊断页展示已注册扩展点；
 * 3) 停用时按插件清理登记。
 *
 * 与各领域注册表（actionTypeRegistry / formulaRegistry / ...）的关系：
 * 领域注册表负责真实生效，本表只负责归属与冲突判定，二者由 plugin-api 同步更新。
 */

import type { PluginExtensionPointKind } from "@/types";

export interface ExtensionClaim {
  pluginId: string;
  kind: PluginExtensionPointKind;
  target: string;
}

const claims = new Map<string, ExtensionClaim>();

function keyOf(kind: string, target: string): string {
  return `${kind}::${target}`;
}

/**
 * 登记一个扩展点占用；若已被**其它**插件占用则返回冲突信息（调用方决定拒绝还是覆盖）。
 * 成功时返回 release：撤销本次登记（对应一次注册的 Disposable）。
 */
export function claimExtension(
  pluginId: string,
  kind: PluginExtensionPointKind,
  target: string,
): { ok: true; release: () => void } | { ok: false; owner: string } {
  const key = keyOf(kind, target);
  const existing = claims.get(key);
  if (existing && existing.pluginId !== pluginId) {
    return { ok: false, owner: existing.pluginId };
  }
  claims.set(key, { pluginId, kind, target });
  return {
    ok: true,
    release: () => {
      const current = claims.get(key);
      if (current && current.pluginId === pluginId && current.kind === kind) claims.delete(key);
    },
  };
}

/** 释放某插件的全部扩展点占用（停用/卸载/失败隔离） */
export function releaseExtensions(pluginId: string): number {
  let removed = 0;
  for (const [key, claim] of claims) {
    if (claim.pluginId === pluginId) {
      claims.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/** 某插件当前占用的扩展点 */
export function extensionsOf(pluginId: string): ExtensionClaim[] {
  return [...claims.values()].filter((c) => c.pluginId === pluginId);
}

/**
 * 冲突检测：给定一组扩展点声明，返回与**其它已登记插件**冲突的条目。
 * 用于在启用前预检（避免 setup 到一半才发现冲突）。
 */
export function findExtensionConflicts(
  pluginId: string,
  points: Array<{ kind: PluginExtensionPointKind; target: string }>,
): Array<{ kind: PluginExtensionPointKind; target: string; owner: string }> {
  const conflicts: Array<{ kind: PluginExtensionPointKind; target: string; owner: string }> = [];
  for (const point of points) {
    const existing = claims.get(keyOf(point.kind, point.target));
    if (existing && existing.pluginId !== pluginId) {
      conflicts.push({ kind: point.kind, target: point.target, owner: existing.pluginId });
    }
  }
  return conflicts;
}

/** 全部占用（诊断用） */
export function listExtensionClaims(): ExtensionClaim[] {
  return [...claims.values()];
}

/** 测试辅助：清空登记表 */
export function resetExtensionRegistry(): void {
  claims.clear();
}
