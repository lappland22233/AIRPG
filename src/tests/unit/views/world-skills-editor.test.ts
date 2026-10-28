// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { createApp, h, nextTick, reactive } from "vue";
import WorldSkillsSection from "@/components/world/WorldSkillsSection.vue";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { SkillDefinition } from "@/types";

function select(element: HTMLSelectElement, value: string): void {
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("技能效果编辑", () => {
  it("显示旧默认和显式目标，并在更换效果类型时保留目标", async () => {
    const world = reactive(testWorld());
    const skill: SkillDefinition = { id: "test", name: "技能", description: "", type: "active", maxLevel: 1, effects: [
      { kind: "heal", amount: 1 },
      { kind: "heal", amount: 2, recipient: "target" },
      { kind: "heal", amount: 3, recipient: "self" },
    ] };
    world.skills = [skill];
    const root = document.createElement("div");
    document.body.append(root);
    const app = createApp({ render: () => h(WorldSkillsSection, { modelValue: world }) });
    try {
      app.mount(root);
      await nextTick();
      const editors = [...root.querySelectorAll<HTMLElement>(".effect-editor")];
      expect(editors.map(editor => editor.querySelector<HTMLSelectElement>("select")!.value)).toEqual(["target", "target", "self"]);
      for (const editor of editors) select(editor.querySelectorAll<HTMLSelectElement>("select")[1], "addStatus");
      await nextTick();
      expect(world.skills[0].effects?.map(effect => effect.recipient)).toEqual([undefined, "target", "self"]);
      select(editors[1].querySelector<HTMLSelectElement>("select")!, "self");
      await nextTick();
      expect(world.skills[0].effects?.[1].recipient).toBe("self");
    } finally {
      app.unmount();
      root.remove();
    }
  });
});
