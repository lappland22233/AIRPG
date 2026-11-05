/**
 * 世界序列化：JSON 导入导出 + schema 版本迁移链（阶段六结构重构）。
 */

import type { WorldDefinition } from "@/types/world";
import type { MemoryPromptCorrection } from "@/types/memory";
import { createDefaultMemoryConfig, WORLD_SCHEMA_VERSION } from "./world-schema";

export interface ParseWorldResult {
  ok: boolean;
  world?: WorldDefinition;
  errors: string[];
  warnings: string[];
}

export type WorldMigrationStep = (raw: Record<string, unknown>, warnings: string[]) => Record<string, unknown>;

/** 声明式版本逐级迁移链 */
export const WORLD_MIGRATIONS: Record<number, WorldMigrationStep> = {
  0: (raw, warnings) => {
    warnings.push("世界 schema 从旧版本升级：补齐结构化记忆配置与默认预算");
    return raw;
  },
};

function normalizePromptCorrections(value: unknown): MemoryPromptCorrection[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): MemoryPromptCorrection[] => {
    if (!entry || typeof entry !== "object") return [];
    const item = entry as Record<string, unknown>;
    if (
      typeof item.id !== "string" ||
      !item.id ||
      typeof item.issueId !== "string" ||
      !item.issueId ||
      (item.scope !== "game" && item.scope !== "memory") ||
      typeof item.instruction !== "string" ||
      !item.instruction.trim()
    )
      return [];
    return [
      {
        id: item.id,
        issueId: item.issueId,
        scope: item.scope,
        instruction: item.instruction.trim().slice(0, 500),
        createdAt: typeof item.createdAt === "number" && Number.isFinite(item.createdAt) ? item.createdAt : 0,
      },
    ];
  });
}

/** 迁移链：按 schemaVersion 逐级升级 */
function migrateWorld(raw: Record<string, unknown>): { world: WorldDefinition; warnings: string[] } {
  const warnings: string[] = [];
  let current = { ...raw };
  let version = typeof raw.schemaVersion === "number" ? raw.schemaVersion : 0;

  while (version < WORLD_SCHEMA_VERSION) {
    const migrator = WORLD_MIGRATIONS[version];
    if (migrator) {
      current = migrator(current, warnings);
    }
    version += 1;
  }

  const defaults = createDefaultMemoryConfig();
  const rawMemoryConfig =
    current.memoryConfig && typeof current.memoryConfig === "object"
      ? (current.memoryConfig as Partial<WorldDefinition["memoryConfig"]>)
      : {};
  const rawBudget =
    rawMemoryConfig.contextBudget && typeof rawMemoryConfig.contextBudget === "object"
      ? rawMemoryConfig.contextBudget
      : {};

  const worldDef = {
    ...current,
    schemaVersion: WORLD_SCHEMA_VERSION,
    memoryConfig: {
      ...defaults,
      ...rawMemoryConfig,
      contextBudget: { ...defaults.contextBudget, ...rawBudget },
      maintenanceSensitivity: ["low", "medium", "high"].includes(String(rawMemoryConfig.maintenanceSensitivity))
        ? rawMemoryConfig.maintenanceSensitivity
        : defaults.maintenanceSensitivity,
      contextLength: ["low", "medium", "high"].includes(String(rawMemoryConfig.contextLength))
        ? rawMemoryConfig.contextLength
        : defaults.contextLength,
      errorCorrectionMode: ["reflection", "context"].includes(String(rawMemoryConfig.errorCorrectionMode))
        ? rawMemoryConfig.errorCorrectionMode
        : defaults.errorCorrectionMode,
      promptCorrections: normalizePromptCorrections(rawMemoryConfig.promptCorrections),
    },
  } as unknown as WorldDefinition;

  return { world: worldDef, warnings };
}

/** Normalize locally stored worlds as well as imported documents. */
export function normalizeWorldDefinition(world: WorldDefinition): WorldDefinition {
  return migrateWorld(world as unknown as Record<string, unknown>).world;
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
  return { ok: true, world: migrated.world, errors: [], warnings: [...warnings, ...migrated.warnings] };
}
