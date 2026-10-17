/**
 * 阶段 9 验收：密钥泄漏检查——导出存档不得包含任何 API 密钥或认证头。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { exportSaveJson, validateSaveFile } from "@/modules/save";
import type { AiConfig } from "@/types/ai";

const SECRET_KEY = "sk-LEAKCANARY-ABCDEF0123456789";
const SECRET_HEADER = "Bearer LEAKHEADER-XYZ";

let worldId = "";

describe("导出存档密钥泄漏检查", () => {
  beforeEach(async () => {
    await resetDatabase();
    const world = testWorld();
    worldId = world.id;
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, { name: "旅行者", startLocationId: world.locations[0].id, startingGold: 100 });
    // 埋入带密钥的 AI 配置
    const config: AiConfig = {
      id: "ai-secret",
      worldId: world.id,
      providerName: "openai-compatible",
      apiBaseUrl: "https://api.example.com/v1",
      apiKey: SECRET_KEY,
      apiKeyStorage: "local",
      modelName: "gpt-secret",
      requestTimeoutMs: 30000,
      maxOutputTokens: 1000,
      temperature: 0.8,
      topP: 1,
      streaming: true,
      jsonMode: true,
      customHeaders: { Authorization: SECRET_HEADER },
      extraParams: { api_key: SECRET_KEY },
      modelProfile: {
        id: "m",
        providerId: "openai-compatible",
        modelName: "gpt-secret",
        supportsJsonMode: true,
        supportsPromptCaching: "unknown",
        supportsStreaming: true,
        currency: "USD",
      },
      cacheConfig: { supportsCaching: "unknown" },
      createdAt: 1,
      updatedAt: 1,
    };
    await aiConfigsRepository.put(config);
    void runtime;
  });

  it("导出 JSON 不含密钥、认证头与 aiConfigs 区块", async () => {
    const json = await exportSaveJson(worldId, `${worldId}:main`);
    expect(json.includes(SECRET_KEY)).toBe(false);
    expect(json.includes("LEAKCANARY")).toBe(false);
    expect(json.includes("LEAKHEADER")).toBe(false);
    expect(json.includes("Bearer ")).toBe(false);
    expect(json.includes("apiConfigs")).toBe(false);
    expect(json.includes("aiConfigs")).toBe(false);
    expect(/sk-[A-Za-z0-9-]{6,}/.test(json)).toBe(false);
    // 导出仍然有效
    const outcome = await validateSaveFile(json);
    expect(outcome.validation.ok).toBe(true);
  });
});
