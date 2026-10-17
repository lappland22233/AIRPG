/**
 * 世界序列化：JSON 导入导出 + schema 版本迁移链。
 */

import type { WorldDefinition } from "@/types/world";
import { WORLD_SCHEMA_VERSION } from "./world-schema";

export interface ParseWorldResult {
  ok: boolean;
  world?: WorldDefinition;
  errors: string[];
  warnings: string[];
}

/** 迁移链：按 schemaVersion 逐级升级（当前无历史版本，预留） */
function migrateWorld(raw: Record<string, unknown>): { world: WorldDefinition; warnings: string[] } {
  const warnings: string[] = [];
  let current = { ...raw } as unknown as WorldDefinition;
  const version = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 0;
  if (version !== WORLD_SCHEMA_VERSION) {
    warnings.push(`世界 schema 版本 ${version} 已迁移到 ${WORLD_SCHEMA_VERSION}`);
    current = { ...current, schemaVersion: WORLD_SCHEMA_VERSION } as WorldDefinition;
  }
  return { world: current, warnings };
}

export function serializeWorld(world: WorldDefinition): string {
  return JSON.stringify(world, null, 2);
}

/** 解析并迁移世界 JSON（不做业务校验，业务校验由 world-validator 负责） */
export function parseWorldJson(json: string): ParseWorldResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (error) {
    return { ok: false, errors: [`JSON 解析失败：${(error as Error).message}`], warnings };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: ["文件内容必须是 JSON 对象"], warnings };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id) errors.push("缺少字段：id");
  if (typeof record.name !== "string") errors.push("缺少字段：name");
  if (typeof record.ruleset !== "object" || record.ruleset === null) errors.push("缺少字段：ruleset");
  if (typeof record.attributeDefinitions !== "object" || record.attributeDefinitions === null) {
    errors.push("缺少字段：attributeDefinitions");
  }
  if (errors.length > 0) return { ok: false, errors, warnings };
  const migrated = migrateWorld(record);
  return { ok: true, world: migrated.world, errors, warnings: [...warnings, ...migrated.warnings] };
}
