import { describe, expect, it } from "vitest";
import { createEmptyState } from "@/modules/engine/game-state";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameAction, RetrievalResult, SummaryRecord } from "@/types";
import { assembleContext, CONTEXT_VOLATILITY_ORDER } from "@/modules/ai/context-builder";

const ratios = {
  fixedPrefixRatio: 0.2,
  stateSceneRatio: 0.15,
  recentRatio: 0.25,
  memoryRatio: 0.3,
  outputReserveRatio: 0.1,
};

function action(message: string): GameAction {
  return {
    id: "action",
    turnId: "turn",
    type: "talk",
    actorId: "player",
    targetIds: ["npc"],
    parameters: { message },
    source: "player",
    createdAt: 1,
    rulesetVersion: 1,
  };
}

function retrieval(): RetrievalResult {
  return {
    hits: [{
      memory: {
        id: "memory-1",
        worldId: "world",
        timelineId: "main",
        category: "event",
        subjectIds: [],
        relatedEntityIds: [],
        content: "港口守卫曾答应帮忙。",
        sourceEventIds: [],
        confidence: 1,
        importance: 0.8,
        importanceLevel: "A",
        factKind: "certain",
        createdAt: 1,
        validFrom: 0,
        status: "active",
        tags: [],
      },
      score: 0.9,
      breakdown: { relevance: 1, importance: 0.8, recency: 0.9, causalRelevance: 0.8, entityMatch: 1 },
    }],
    excluded: [],
    durationMs: 1,
    scannedCount: 1,
  };
}

describe("按变动频率组装 AI 上下文", () => {
  it("把稳定规则和低频场景放在前面，把记忆、历史和本轮行动依次放到后面", () => {
    const state = createEmptyState(testWorld(), "main");
    const make = (message: string) => assembleContext({
      state,
      action: action(message),
      fixedPrefixMessage: { role: "system", content: "固定世界前缀" },
      stateSceneText: "当前地点与角色状态",
      recentText: "上一轮对话记录",
      retrieval: retrieval(),
      constraintText: "固定回复约束",
      maxContextTokens: 10_000,
      ratios,
    });

    const first = make("问守卫是否记得承诺");
    const second = make("问守卫现在是否能帮忙");

    expect(CONTEXT_VOLATILITY_ORDER).toEqual([
      "fixed-prefix",
      "stable-constraints",
      "state-scene",
      "retrieved-memories",
      "recent-history",
      "player-action",
    ]);
    expect(first.messages.map((message) => message.content)).toEqual([
      "固定世界前缀",
      "固定回复约束",
      "当前地点与角色状态",
      "【检索到的历史记忆】\n- [A] 港口守卫曾答应帮忙。",
      "【近期记录】\n上一轮对话记录",
      expect.stringContaining('"message":"问守卫是否记得承诺"'),
    ]);
    expect(first.messages.slice(0, -1)).toEqual(second.messages.slice(0, -1));
    expect(first.messages.at(-1)?.content).not.toBe(second.messages.at(-1)?.content);
    expect(first.messages.slice(0, 2).every((message) => message.role === "system")).toBe(true);
  });

  it("把事件摘要作为非权威检索线索注入，不替代结构化记忆", () => {
    const state = createEmptyState(testWorld(), "main");
    const summary: SummaryRecord = {
      id: "summary-1", worldId: "world", timelineId: "main", fromSeq: 1, toSeq: 12,
      turnRange: ["turn-1", "turn-12"], content: "北港灯塔熄灭后，守卫封锁了海湾入口。",
      keyFacts: ["CHARACTER_TALKED:守卫承认封锁入口"], createdAt: 1, sourceEventIds: ["event-12"],
    };
    const result = assembleContext({
      state,
      action: action("询问港口近况"),
      fixedPrefixMessage: { role: "system", content: "固定世界前缀" },
      stateSceneText: "当前地点与角色状态",
      recentText: "近期记录",
      retrieval: null,
      summaries: [summary],
      maxContextTokens: 10_000,
      ratios,
    });
    const memoryMessage = result.messages.find((message) => message.content.includes("北港灯塔熄灭"));
    expect(memoryMessage?.content).toContain("不是权威状态");
    expect(memoryMessage?.content).toContain("CHARACTER_TALKED:守卫承认封锁入口");
  });
});
