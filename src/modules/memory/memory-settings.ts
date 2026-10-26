import type { MemoryConfig } from "@/types/world";

export interface EffectiveMemoryPreset {
  maintenanceIntervalTurns: number;
  recentTurns: number;
  retrievalTopK: number;
  maxContextTokens: number;
}

const PRESETS = {
  low: { maintenanceIntervalTurns: 10, recentTurns: 2, retrievalMultiplier: 0.5, contextMultiplier: 0.5 },
  medium: { maintenanceIntervalTurns: 5, recentTurns: 5, retrievalMultiplier: 1, contextMultiplier: 0.75 },
  high: { maintenanceIntervalTurns: 1, recentTurns: 10, retrievalMultiplier: 1.67, contextMultiplier: 1 },
} as const;

/** Resolve legacy-compatible per-world settings into bounded runtime values. */
export function resolveMemoryPreset(
  memoryConfig: MemoryConfig,
  modelContextWindow?: number,
): EffectiveMemoryPreset {
  const maintenance = PRESETS[memoryConfig.maintenanceSensitivity ?? "medium"] ?? PRESETS.medium;
  const context = PRESETS[memoryConfig.contextLength ?? "medium"] ?? PRESETS.medium;
  const configuredMaximum = Math.max(1000, memoryConfig.contextBudget.maxContextTokens || 32000);
  const providerMaximum = typeof modelContextWindow === "number" && Number.isFinite(modelContextWindow) && modelContextWindow > 0
    ? modelContextWindow
    : configuredMaximum;
  const minimumBudget = Math.min(1000, providerMaximum);

  return {
    maintenanceIntervalTurns: maintenance.maintenanceIntervalTurns,
    recentTurns: context.recentTurns,
    retrievalTopK: Math.max(1, Math.round((memoryConfig.retrievalTopK || 12) * context.retrievalMultiplier)),
    maxContextTokens: Math.max(minimumBudget, Math.min(providerMaximum, Math.floor(configuredMaximum * context.contextMultiplier))),
  };
}
