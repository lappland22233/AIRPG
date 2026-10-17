/**
 * 本地叙事「关系/成长」分支单元测试。
 *
 * 覆盖：RELATION_CHANGED（NPC 视角与玩家视角两种方向、升降措辞、维度中文名）、
 * FAVORABILITY_CHANGED（带档位标签的亲近/冷淡措辞）、EXPERIENCE_GAINED、LEVEL_UP。
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import { narrateLocally } from "@/modules/narrative/local-narrator";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import type { GameState } from "@/modules/engine/game-state";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let npcId: string;

/** 当前权威状态 */
function state(): GameState {
  return runtime.getState();
}

function gameEvent(type: string, payload: Record<string, unknown>): GameEvent {
  return {
    id: uuid(),
    timelineId: runtime.timelineId,
    turnId: "turn-test",
    seq: 1,
    type,
    targetIds: [],
    payload,
    occurredAt: 0,
    sourceActionId: "action-test",
    rulesetVersion: 1,
    importance: "A",
  };
}

function narrate(type: string, payload: Record<string, unknown>): string {
  return narrateLocally([gameEvent(type, payload)], state()).narration;
}

describe("本地叙事：关系与成长分支", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    npcId = world.npcs![0].id;
  });

  it("RELATION_CHANGED：subjectId 是 NPC 时写「NPC 对你的维度有所变化」", () => {
    const up = narrate("RELATION_CHANGED", { subjectId: npcId, targetId: playerId, dimension: "trust", delta: 5 });
    expect(up).toContain(world.npcs![0].name);
    expect(up).toContain("信任");
    expect(up).toContain("提升");

    const down = narrate("RELATION_CHANGED", { subjectId: npcId, targetId: playerId, dimension: "hostility", delta: -3 });
    expect(down).toContain("敌意");
    expect(down).toContain("下降");
  });

  it("RELATION_CHANGED：subjectId 是玩家时写「你与对方的维度有所变化」", () => {
    const text = narrate("RELATION_CHANGED", { subjectId: playerId, targetId: npcId, dimension: "respect", delta: 2 });
    expect(text).toContain("你与");
    expect(text).toContain(world.npcs![0].name);
    expect(text).toContain("尊重");
    expect(text).toContain("提升");
  });

  it("FAVORABILITY_CHANGED：上升写「更亲近了」并带档位标签", () => {
    const text = narrate("FAVORABILITY_CHANGED", { subjectId: npcId, targetId: playerId, delta: 40, valueAfter: 40 });
    expect(text).toContain(world.npcs![0].name);
    expect(text).toContain("更亲近了");
    expect(text).toContain("熟络");
  });

  it("FAVORABILITY_CHANGED：下降写「冷淡了下来」并带档位标签", () => {
    const text = narrate("FAVORABILITY_CHANGED", { subjectId: npcId, targetId: playerId, delta: -40, valueAfter: -40 });
    expect(text).toContain("冷淡了下来");
    expect(text).toContain("疏远");
  });

  it("EXPERIENCE_GAINED：写出获得的经验量", () => {
    expect(narrate("EXPERIENCE_GAINED", { characterId: playerId, amount: 25 })).toContain("25 点经验");
  });

  it("LEVEL_UP：写出升到的等级", () => {
    expect(narrate("LEVEL_UP", { characterId: playerId, toLevel: 3 })).toContain("3 级");
  });
});
