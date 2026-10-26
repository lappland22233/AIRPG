/**
 * 引擎语义修复（P2-2 / P2-3 / P2-18）：
 * - 任务阶段推进记录真实跨度（不再写死 from/to = active），解锁有独立事件；
 * - 回合数推导只有一套实现（回档 / 导入不再把 AI 提议批算成玩家回合）；
 * - 深拷贝优先 structuredClone（语义无损），实体文档只写变更项。
 */

import { describe, expect, it, beforeEach } from "vitest";
import { applyEvent, createEmptyState, type GameState } from "@/modules/engine/game-state";
import { countPlayerTurns } from "@/modules/engine/turn-count";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { deriveTurnCount } from "@/modules/save/timeline-manager";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { deepClone } from "@/db/clone";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import { uuid } from "@/db/uuid";
import type { GameEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let state: GameState;

function event(type: string, payload: Record<string, unknown>, sourceActionId: string, actorId?: string): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-1",
    seq: 1,
    type,
    actorId,
    targetIds: [],
    payload,
    occurredAt: state.worldTime,
    sourceActionId,
    rulesetVersion: 1,
    importance: "B",
  };
}

describe("P2-2 任务阶段历史", () => {
  beforeEach(() => {
    world = testWorld();
    state = createEmptyState(world, "main");
    instantiateQuests(state);
    const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
    player.timelineId = state.timelineId;
    state.characters.set(player.id, player);
  });

  it("QUEST_STAGE_CHANGED 记录真实 fromStage/toStage，且不产生一致性告警", () => {
    const questId = world.quests[0].id;
    applyEvent(state, event("QUEST_ACCEPTED", { questId }, "action-accept"));
    const quest = state.quests.get(questId)!;
    expect(quest.stage).toBe(0);

    applyEvent(state, event("QUEST_STAGE_CHANGED", { questId, fromStage: 0, toStage: 1 }, "action-progress"));
    const entry = quest.history[quest.history.length - 1];
    expect(entry.fromStage).toBe(0);
    expect(entry.toStage).toBe(1);
    expect(entry.to).toBe("active");
    expect(quest.stage).toBe(1);

    const report = runIntegrityCheck(state, []);
    expect(report.problems.filter((p) => p.code.startsWith("quest_stage"))).toHaveLength(0);
  });

  it("QUEST_UNLOCKED 写入 locked → available 的历史（回放后解锁不丢失）", () => {
    const locked = world.quests.find((q) => q.prerequisites.length > 0) ?? world.quests[0];
    const quest = state.quests.get(locked.id)!;
    quest.status = "locked";
    applyEvent(state, event("QUEST_UNLOCKED", { questId: locked.id }, "action-unlock"));
    expect(quest.status).toBe("available");
    const entry = quest.history[quest.history.length - 1];
    expect(entry.from).toBe("locked");
    expect(entry.to).toBe("available");
  });
});

describe("P2-3 回合数推导（唯一实现）", () => {
  it("AI 提议批与系统伪行动不计入回合；两处推导结果一致", () => {
    const events = [
      { sourceActionId: "spawn-1", type: "CHARACTER_SPAWNED" },
      { sourceActionId: "spawn-2", type: "CHARACTER_SPAWNED" },
      { sourceActionId: "action-1", type: "PLAYER_MOVED" },
      { sourceActionId: "ai-prop-turn-1", type: "GOLD_CHANGED" },
      { sourceActionId: "ai-confirm-prop-9", type: "ITEM_ACQUIRED" },
      { sourceActionId: "npc-agency-turn-1", type: "CHARACTER_TALKED" },
      { sourceActionId: "combat-1", type: "COMBAT_STARTED" },
      { sourceActionId: "action-2", type: "CHARACTER_TALKED" },
    ] as unknown as GameEvent[];
    expect(countPlayerTurns(events)).toBe(2);
    // 存档侧曾经只排除 SPAWN/COMBAT → 会把 2 个 AI 提议批也算成回合（得 4）
    expect(deriveTurnCount(events)).toBe(2);
  });
});

describe("P2-18 深拷贝语义", () => {
  it("structuredClone 路径保留 NaN / undefined / Map（JSON 往返会破坏它们）", () => {
    const source = { n: Number.NaN, missing: undefined as unknown, map: new Map([["a", 1]]), list: [1, undefined] };
    const clone = deepClone(source);
    expect(Number.isNaN(clone.n)).toBe(true);
    expect("missing" in clone).toBe(true);
    expect(clone.map instanceof Map).toBe(true);
    expect(clone.map.get("a")).toBe(1);
  });

  it("不可结构化克隆的对象回退 JSON 往返（不抛错）", () => {
    const payload = { fn: () => 1, value: 2 };
    const clone = deepClone(payload);
    expect(clone.value).toBe(2);
    expect(clone.fn).toBeUndefined();
  });
});
