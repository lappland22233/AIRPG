import { describe, expect, it } from "vitest";
import { cleanDialogueLines, cleanDialogueText, verifyDialogueLines } from "@/modules/narrative/dialogue-guard";
import { createEmptyState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { CharacterState } from "@/types";

function makeState() {
  const world = testWorld();
  const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "旅者", startLocationId: world.locations[0].id });
  player.timelineId = "main";
  state.characters.set(player.id, player);

  const npc = createNpcCharacter(world, "main", {
    id: "npc-salt",
    name: "老盐",
    locationId: player.locationId,
    personality: "说话短，爱用潮水打比方",
  });
  state.characters.set(npc.id, npc);

  const npc2 = createNpcCharacter(world, "main", {
    id: "npc-clerk",
    name: "账房先生",
    locationId: player.locationId,
  });
  state.characters.set(npc2.id, npc2);

  const dead = createNpcCharacter(world, "main", {
    id: "npc-dead",
    name: "死者",
    locationId: player.locationId,
  });
  dead.alive = false;
  dead.actionState = "dead";
  state.characters.set(dead.id, dead);

  const far = createNpcCharacter(world, "main", {
    id: "npc-far",
    name: "远方的人",
    locationId: world.locations[1].id,
  });
  state.characters.set(far.id, far);

  return { world, state, player, npc, npc2, dead, far } as {
    world: ReturnType<typeof testWorld>;
    state: ReturnType<typeof createEmptyState>;
    player: CharacterState;
    npc: CharacterState;
    npc2: CharacterState;
    dead: CharacterState;
    far: CharacterState;
  };
}

describe("对白守卫：清洗", () => {
  it("去掉「名字：」前缀、引号与括号动作", () => {
    expect(cleanDialogueText("老盐：“今天潮水不错。（点头）”")).toBe("今天潮水不错。");
    expect(cleanDialogueText("他说：你好")).toBe("你好");
  });

  it("纯动作不当作台词，普通情绪表达仍可作为台词", () => {
    expect(cleanDialogueText("（沉默地点了点头）")).toBe("");
    expect(cleanDialogueText("沉默")).toBe("");
    expect(cleanDialogueText("我很担心你。")).toBe("我很担心你。");
  });

  it("批量清洗时去重", () => {
    const lines = cleanDialogueLines([
      { characterId: "npc-salt", text: "今天潮水不错。" },
      { characterId: "npc-clerk", text: "今天潮水不错。" },
    ]);
    expect(lines).toHaveLength(1);
  });

  it("长对白使用可配置上限，保留原文且按设定截断", () => {
    const text = "这件事我得仔细跟你说清楚。".repeat(12);
    expect(cleanDialogueText(text, 300)).toBe(text);
    expect(cleanDialogueText(text, 100).length).toBeLessThanOrEqual(100);
    const { state, npc } = makeState();
    const result = verifyDialogueLines({ lines: [{ characterId: npc.id, text }], state, narration: "", maxCharacters: 300 });
    expect(result.accepted[0].text).toBe(text);
  });

  it("极短上限保留台词且不会拆开代理对", () => {
    expect(cleanDialogueLines([{ characterId: "npc-salt", text: "你好" }], 1)[0].text).toBe("你");
    expect(cleanDialogueLines([{ characterId: "npc-salt", text: "😀你好" }], 2)[0].text).toBe("😀你");
    expect(cleanDialogueText("𠀀你好", 2)).toBe("𠀀你");
    expect(Array.from(cleanDialogueText("😀你好啊", 3))).toHaveLength(3);
  });
});

describe("对白守卫：说话人与内容复核", () => {
  it("在场存活 NPC 的台词被接受", () => {
    const { state, npc } = makeState();
    const result = verifyDialogueLines({
      lines: [{ characterId: npc.id, text: "今天潮水不错。", emotion: "平静" }],
      state,
      narration: "老盐把渔网摊在石阶上。",
    });
    expect(result.accepted).toEqual([{ characterId: npc.id, text: "今天潮水不错。", emotion: "平静" }]);
    expect(result.rejected).toHaveLength(0);
  });

  it("玩家/死者/不在场角色都不能说话", () => {
    const { state, player, dead, far } = makeState();
    const result = verifyDialogueLines({
      lines: [
        { characterId: player.id, text: "我自己说一句。" },
        { characterId: dead.id, text: "我还活着。" },
        { characterId: far.id, text: "隔着半座港。" },
      ],
      state,
      narration: "码头空着。",
    });
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected).toHaveLength(3);
    expect(result.rejected.map((item) => item.reason).join("｜")).toContain("不是 NPC");
  });

  it("每人最多一条、总数有上限", () => {
    const { state, npc, npc2 } = makeState();
    const result = verifyDialogueLines({
      lines: [
        { characterId: npc.id, text: "第一句。" },
        { characterId: npc.id, text: "第二句。" },
        { characterId: npc2.id, text: "我也说一句。" },
      ],
      state,
      narration: "两人都在。",
      maxLines: 2,
    });
    expect(result.accepted.map((line) => line.text)).toEqual(["第一句。", "我也说一句。"]);
    expect(result.rejected[0].reason).toContain("已经说过");
  });

  it("复述旁白、与最近台词高度相似都被剔除", () => {
    const { state, npc } = makeState();
    const result = verifyDialogueLines({
      lines: [{ characterId: npc.id, text: "把渔网摊在石阶上" }],
      state,
      narration: "老盐把渔网摊在石阶上，等着潮水回头。",
      recentLines: { [npc.id]: ["今天潮水不错。"] },
    });
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0].reason).toContain("复述");

    const repeated = verifyDialogueLines({
      lines: [{ characterId: npc.id, text: "今天潮水不错。" }],
      state,
      narration: "老盐蹲在泊位边。",
      recentLines: { [npc.id]: ["今天潮水不错。"] },
    });
    expect(repeated.accepted).toHaveLength(0);
    expect(repeated.rejected[0].reason).toContain("相似");
  });
});
