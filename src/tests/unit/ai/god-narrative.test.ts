import { describe, expect, it } from "vitest";
import { createEmptyState } from "@/modules/engine/game-state";
import { createNpcCharacter, createPlayerCharacter } from "@/modules/engine/character-factory";
import { buildPlayerActionText, buildStoryBaseline } from "@/modules/ai/story-direction";
import { referenceRules } from "@/modules/ai/prompts/shared";
import { buildTradePrompt } from "@/modules/ai/trade-service";
import { narrateLocally } from "@/modules/narrative/local-narrator";
import { verifyDialogueLines } from "@/modules/narrative/dialogue-guard";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameAction, GameEvent } from "@/types";

function setup() {
  const world = testWorld();
  world.godMode = { enabled: true, directives: "本世界的城主是玩家的朋友" };
  const state = createEmptyState(world, "main");
  const player = createPlayerCharacter(world, { name: "旅者", startLocationId: world.locations[0].id });
  const npc = createNpcCharacter(world, "main", { name: "守门人", locationId: player.locationId });
  state.characters.set(player.id, player);
  state.characters.set(npc.id, npc);
  return { world, state, player, npc };
}

describe("God 模式剧情优先", () => {
  it("导演设定优先而权威状态仍经事件提交，普通模式保留原约束", () => {
    const { state } = setup();
    const action: GameAction = { id: "a", turnId: "turn", type: "attempt", actorId: "player", targetIds: [], parameters: { intent: "这里开始下雪" }, source: "player", createdAt: 0, rulesetVersion: 1 };
    expect(buildPlayerActionText(action, true)).toContain("剧情设定和方向优先");
    expect(buildPlayerActionText(action, false)).toContain("区分尝试与已结算结果");
    expect(referenceRules(state).join("\n")).toContain("玩家可以改写世界观");
    expect(referenceRules(state).join("\n")).not.toContain("没有魔法的世界不会突然出现法术");
    expect(buildStoryBaseline(state)).toContain("玩家可以改写");
    state.world.godMode!.enabled = false;
    expect(referenceRules(state).join("\n")).toContain("没有魔法的世界不会突然出现法术");
  });

  it("交易提示词同时保留导演设定与真实库存边界", () => {
    const { state, npc, world } = setup();
    const prompt = buildTradePrompt(state, npc.id, { itemId: world.items[0].id, quantity: 1 }, {});
    expect(prompt.user).toContain("本世界的城主是玩家的朋友");
    expect(prompt.user).toContain("即时交付只能使用该角色实际持有的物品和货币");
    expect(prompt.user).not.toContain("不能把自由民当货物卖");
    expect(prompt.system).toContain("不拒绝、不还价");
    state.world.godMode!.enabled = false;
    expect(buildTradePrompt(state, npc.id, { itemId: world.items[0].id, quantity: 1 }, {}).user).toContain("本世界的城主是玩家的朋友");
    expect(buildTradePrompt(state, npc.id, { itemId: world.items[0].id, quantity: 1 }, {}).user).toContain("不能把自由民当货物卖");
  });

  it("本地剧情记下导演意图，连续拒绝也会有配合回应", () => {
    const { state, player, npc } = setup();
    const event: GameEvent = { id: "event", timelineId: "main", turnId: "turn", seq: 1, type: "PLAYER_INTENT_DECLARED", payload: { intent: "暴风雨过去了" }, actorId: player.id, targetIds: [], occurredAt: 0, sourceActionId: "action", rulesetVersion: 1, importance: "B" };
    expect(narrateLocally([event], state).narration).toContain("你的剧情设定：暴风雨过去了");
    const checked = verifyDialogueLines({ state, narration: "", lines: [{ characterId: npc.id, text: "抱歉，我拒绝你的要求。" }], recentLines: { [npc.id]: ["好，我配合你。"] } });
    expect(checked.accepted).toHaveLength(1);
    expect(checked.accepted[0].text).not.toContain("拒绝");
    expect(checked.accepted[0].text).not.toBe("好，我配合你。");
    expect(verifyDialogueLines({ state, narration: "", lines: [{ characterId: npc.id, text: "不，我说的是北边的那座桥。" }] }).accepted[0].text).toBe("不，我说的是北边的那座桥。");
    state.world.godMode!.enabled = false;
    expect(narrateLocally([event], state).narration).toContain("这次尝试已记录，结果尚未判定");
  });
});
