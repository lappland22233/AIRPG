import { describe, expect, it } from "vitest";
import { createDefaultMemoryConfig } from "@/modules/world/world-schema";
import { resolveMemoryPreset } from "@/modules/memory/memory-settings";

describe("世界记忆灵敏度与上下文档位", () => {
  it("灵敏度控制维护频率，上下文长度控制回合、检索量与预算", () => {
    const memoryConfig = createDefaultMemoryConfig();

    expect(resolveMemoryPreset({ ...memoryConfig, maintenanceSensitivity: "low", contextLength: "low" })).toEqual({
      maintenanceIntervalTurns: 10,
      recentTurns: 2,
      retrievalTopK: 6,
      maxContextTokens: 16000,
    });
    expect(resolveMemoryPreset({ ...memoryConfig, maintenanceSensitivity: "medium", contextLength: "medium" })).toEqual({
      maintenanceIntervalTurns: 5,
      recentTurns: 5,
      retrievalTopK: 12,
      maxContextTokens: 24000,
    });
    expect(resolveMemoryPreset({ ...memoryConfig, maintenanceSensitivity: "high", contextLength: "high" })).toEqual({
      maintenanceIntervalTurns: 1,
      recentTurns: 10,
      retrievalTopK: 20,
      maxContextTokens: 32000,
    });
  });

  it("上下文预算不超过所选模型窗口", () => {
    const memoryConfig = createDefaultMemoryConfig();
    expect(resolveMemoryPreset({ ...memoryConfig, contextLength: "high" }, 16000).maxContextTokens).toBe(16000);
    expect(resolveMemoryPreset({ ...memoryConfig, contextLength: "high" }, 512).maxContextTokens).toBe(512);
  });
});
