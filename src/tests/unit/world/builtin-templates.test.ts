import { beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_TEMPLATES } from "@/modules/world/world-templates";
import { checkWorldLaunchable, validateWorld } from "@/modules/world/world-validator";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";

describe("内置开放世界模板", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  it("提供多种风格且所有模板均可直接启动", () => {
    expect(BUILTIN_TEMPLATES.length).toBeGreaterThanOrEqual(5);
    expect(new Set(BUILTIN_TEMPLATES.map((template) => template.id)).size).toBe(BUILTIN_TEMPLATES.length);

    for (const template of BUILTIN_TEMPLATES) {
      const world = template.build();
      expect(world.name).toBe(template.name);
      expect(world.story?.premise.length).toBeGreaterThan(0);
      expect(world.story?.milestones.length).toBeGreaterThanOrEqual(4);
      expect(world.quests.length).toBeGreaterThanOrEqual(2);
      expect(world.weeklyQuestPool?.length).toBeGreaterThanOrEqual(3);
      expect(validateWorld(world).errors).toEqual([]);
      expect(checkWorldLaunchable(world).ok).toBe(true);
    }
  });

  it("新增模板提供开放式冒险开局，不绑定新手教程步骤", () => {
    const addedTemplates = BUILTIN_TEMPLATES.filter((template) =>
      ["builtin.star-frontier", "builtin.salt-road", "builtin.long-summer"].includes(template.id),
    );

    expect(addedTemplates).toHaveLength(3);
    for (const template of addedTemplates) {
      const world = template.build();
      expect(world.intro?.openingNarration).toBeTruthy();
      expect(world.intro?.tutorialSteps).toEqual([]);
      expect(world.narrativeConfig.explorationFreedom).toBeGreaterThanOrEqual(0.8);
      expect(world.quests.length).toBeGreaterThanOrEqual(3);
    }
  });

  it("三个新增世界均可初始化角色、任务与周常内容", async () => {
    const addedTemplates = BUILTIN_TEMPLATES.filter((template) =>
      ["builtin.star-frontier", "builtin.salt-road", "builtin.long-summer"].includes(template.id),
    );

    for (const template of addedTemplates) {
      const world = template.build();
      const runtime = await startTemplateWorld(world);
      expect(runtime.getState().world.name).toBe(template.name);
      expect(runtime.getPlayer()).toBeDefined();
      expect(runtime.getState().quests.size).toBeGreaterThanOrEqual(3);
    }
  });
});
