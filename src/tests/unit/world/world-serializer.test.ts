import { describe, expect, it } from "vitest";
import { parseWorldJson, serializeWorld } from "@/modules/world/world-serializer";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { buildNeonAbyssWorld } from "@/modules/world/templates/neon-abyss";
import { validateWorld } from "@/modules/world/world-validator";

describe("world-serializer", () => {
  it("序列化 → 解析 往返一致（含深层结构）", () => {
    const world = buildGrayHarborWorld();
    const json = serializeWorld(world);
    const parsed = parseWorldJson(json);
    expect(parsed.ok).toBe(true);
    expect(parsed.world).toEqual(world);
  });

  it("拒绝非 JSON 对象", () => {
    expect(parseWorldJson("[1,2,3]").ok).toBe(false);
    expect(parseWorldJson("not json").ok).toBe(false);
  });

  it("缺少必填字段时报错", () => {
    const result = parseWorldJson(JSON.stringify({ name: "x" }));
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("id"))).toBe(true);
  });

  it("schema 版本不一致时给出迁移警告", () => {
    const world = buildNeonAbyssWorld();
    const raw = JSON.stringify({ ...world, schemaVersion: 0 });
    const parsed = parseWorldJson(raw);
    expect(parsed.ok).toBe(true);
    expect(parsed.warnings.length).toBeGreaterThan(0);
    expect(parsed.world?.schemaVersion).toBe(1);
  });

  it("解析后的模板仍能通过业务校验", () => {
    for (const world of [buildGrayHarborWorld(), buildNeonAbyssWorld()]) {
      const parsed = parseWorldJson(serializeWorld(world));
      expect(parsed.ok).toBe(true);
      expect(validateWorld(parsed.world!).errors).toEqual([]);
      expect(world.ruleset.endingConditions).toEqual([]);
    }
  });
});
