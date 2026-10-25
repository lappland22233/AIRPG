import { describe, expect, it } from "vitest";
import type { GameState } from "@/modules/engine/game-state";
import { buildStoryBaseline } from "@/modules/ai/story-direction";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { buildNeonAbyssWorld } from "@/modules/world/templates/neon-abyss";

describe("内置世界的开放式剧情提示词", () => {
  it.each([
    ["灰鸦港的迷雾", buildGrayHarborWorld],
    ["霓虹深渊", buildNeonAbyssWorld],
  ])("%s 使用长期世界基线，而不是把主线当成教程顺序", (_name, buildWorld) => {
    const world = buildWorld();
    const baseline = buildStoryBaseline({ world } as unknown as GameState);

    expect(world.story).toBeDefined();
    expect(world.story!.milestones.length).toBeGreaterThanOrEqual(4);
    expect(world.story!.divergencePolicy).toContain("可选");
    expect(baseline).toContain("不是新手教程脚本");
    expect(baseline).toContain("作者的分支建议");
    expect(baseline).not.toContain("默认主线顺序");
  });
});
