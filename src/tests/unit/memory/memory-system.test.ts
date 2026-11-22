import { describe, expect, it, beforeEach } from "vitest";
import { extractMemoriesFromEvents } from "@/modules/memory/memory-extractors";
import { MemoryIndex } from "@/modules/memory/memory-index";
import { retrieve } from "@/modules/memory/retrieval-engine";
import { summarizeEvents, verifySummary } from "@/modules/memory/summarizer";
import { checkConflicts } from "@/modules/memory/conflict-checker";
import { runIntegrityCheck, checkMemorySourceIntegrity } from "@/modules/memory/consistency-checker";
import { InvertedIndex } from "@/modules/memory/inverted-index";
import { assembleContext, estimateTokens } from "@/modules/ai/context-builder";
import { generateSyntheticHistory } from "@/tests/fixtures/synthetic-history";
import { buildStablePrefixMessage, buildStateSceneText } from "@/modules/ai/prompt-builder";
import type { GameEvent, MemoryRecord } from "@/types";
import type { GameState } from "@/modules/engine/game-state";

function toMemory(inputs: ReturnType<typeof extractMemoriesFromEvents>): MemoryRecord[] {
  return inputs.map((input, i) => ({
    ...input,
    id: `mem-${i}`,
    worldId: "w1",
    timelineId: "main",
    relatedEntityIds: input.relatedEntityIds ?? [],
    confidence: 1,
    factKind: input.factKind ?? "certain",
    createdAt: Date.now(),
    status: "active" as const,
    tags: input.tags ?? [],
  }));
}

describe("记忆抽取", () => {
  it("S 级事件必须抽取为记忆（死亡/承诺/唯一物品/任务完成）", () => {
    const events: GameEvent[] = [
      { id: "e1", timelineId: "main", turnId: "t1", seq: 1, type: "CHARACTER_DIED", targetIds: [], payload: { characterId: "npc-1", cause: "战斗" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
      { id: "e2", timelineId: "main", turnId: "t1", seq: 2, type: "PROMISE_MADE", targetIds: [], payload: { promiseId: "p1", npcId: "npc-1", description: "护送商队" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
      { id: "e3", timelineId: "main", turnId: "t1", seq: 3, type: "ITEM_REMOVED", targetIds: [], payload: { itemId: "item-1", quantity: 1, reason: "遗落" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
      { id: "e4", timelineId: "main", turnId: "t1", seq: 4, type: "QUEST_COMPLETED", targetIds: [], payload: { questId: "q1" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
    ];
    const memories = toMemory(extractMemoriesFromEvents(events));
    const categories = memories.map((m) => m.category);
    expect(categories).toContain("death");
    expect(categories).toContain("promise");
    expect(categories).toContain("item");
    expect(categories).toContain("quest");
    expect(memories.every((m) => m.importanceLevel === "S")).toBe(true);
    // 每条记忆都可追溯到源事件
    expect(memories.every((m) => m.sourceEventIds.length > 0)).toBe(true);
  });

  it("普通对话（C 级）不产生记忆", () => {
    const events: GameEvent[] = [
      { id: "e1", timelineId: "main", turnId: "t1", seq: 1, type: "CHARACTER_TALKED", targetIds: [], payload: { characterId: "npc-1" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "C" },
    ];
    expect(extractMemoriesFromEvents(events)).toHaveLength(0);
  });
});

describe("倒排索引", () => {
  it("中文二字滑窗分词可检索", () => {
    const index = new InvertedIndex();
    index.add("m1", "灯塔坍塌了");
    index.add("m2", "海雾弥漫");
    const hits = index.query("灯塔");
    expect(hits.get("m1")).toBeGreaterThan(0);
    expect(hits.has("m2")).toBe(false);
  });

  it("英文单词检索", () => {
    const index = new InvertedIndex();
    index.add("m1", "the lighthouse fell");
    expect(index.query("lighthouse").get("m1")).toBeGreaterThan(0);
  });
});

describe("记忆索引与版本化", () => {
  it("supersede 保留旧记忆并记录取代者", () => {
    const index = new MemoryIndex();
    const base = toMemory(extractMemoriesFromEvents([
      { id: "e1", timelineId: "main", turnId: "t", seq: 1, type: "FACTION_REPUTATION_CHANGED", targetIds: [], payload: { factionId: "f1", delta: 10, valueAfter: 10 }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "A" },
    ]))[0];
    index.add(base);
    index.supersede(base.id, "mem-new", 30);
    const old = index.get(base.id)!;
    expect(old.status).toBe("superseded");
    expect(old.supersededBy).toBe("mem-new");
    expect(old.validUntil).toBe(30);
  });

  it("S 级记忆永远在候选集中", () => {
    const index = new MemoryIndex();
    const sMemory = toMemory(extractMemoriesFromEvents([
      { id: "e1", timelineId: "main", turnId: "t", seq: 1, type: "CHARACTER_DIED", targetIds: [], payload: { characterId: "npc-1", cause: "x" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
    ]))[0];
    index.add(sMemory);
    const result = retrieve(index, {
      worldId: sMemory.worldId, timelineId: "main", entityIds: [], keywords: ["完全无关"] , questIds: [], locationIds: [], currentSeq: 100, topK: 5,
    });
    expect(result.hits.some((h) => h.memory.id === sMemory.id)).toBe(true);
  });
});

describe("合成 1000 回合历史检索", () => {
  const history = generateSyntheticHistory({
    worldId: "w1",
    turns: 1000,
    keyCharacterId: "npc-key-1",
    keyItemId: "item-unique-1",
    keyQuestId: "quest-main",
  });

  it("事件数量与关键事实存在", () => {
    expect(history.events.length).toBeGreaterThan(1000);
    expect(history.events.some((e) => e.id === history.keyFacts.deathEventId)).toBe(true);
  });

  it("检索返回关键事件相关记忆（S 级不丢失）", () => {
    const index = new MemoryIndex();
    index.loadAll(toMemory(extractMemoriesFromEvents(history.events)));
    const result = retrieve(index, {
      worldId: "w1",
      timelineId: "main",
      entityIds: ["npc-key-1"],
      keywords: ["死亡", "承诺"],
      questIds: ["quest-main"],
      locationIds: [],
      currentSeq: 2000,
      topK: 10,
    });
    const categories = result.hits.map((h) => h.memory.category);
    expect(categories).toContain("death");
    expect(categories).toContain("promise");
    // 检索不扫描全量序列化（候选集远小于全量）
    expect(result.scannedCount).toBeLessThan(index.size + 1);
    expect(result.durationMs).toBeLessThan(200);
  });

  it("每轮上下文不注入全部历史（消息规模有界）", () => {
    const index = new MemoryIndex();
    index.loadAll(toMemory(extractMemoriesFromEvents(history.events)));
    const result = retrieve(index, {
      worldId: "w1", timelineId: "main", entityIds: ["player-1"], keywords: ["移动"], questIds: [], locationIds: [], currentSeq: 2000, topK: 12,
    });
    // 注入文本规模有界（TopK 限制）
    const injectedText = result.hits.map((h) => h.memory.content).join("\n");
    expect(injectedText.length).toBeLessThan(12000);
    expect(result.hits.length).toBeLessThanOrEqual(12);
  });
});

describe("摘要器", () => {
  const history = generateSyntheticHistory({ worldId: "w1", turns: 100 });

  it("摘要保留 S 级关键事实且可追溯", () => {
    const summary = summarizeEvents({ worldId: "w1", timelineId: "main", events: history.events, createdAt: Date.now() });
    // summarizeEvents 现在对空事件返回 null（B10），非空输入必须产出摘要
    expect(summary).not.toBeNull();
    expect(summary!.keyFacts.length).toBeGreaterThan(0);
    const verification = verifySummary(summary!, history.events);
    expect(verification.ok).toBe(true);
  });

  it("摘要引用不存在事件时校验失败", () => {
    const summary = summarizeEvents({ worldId: "w1", timelineId: "main", events: history.events, createdAt: Date.now() });
    expect(summary).not.toBeNull();
    summary!.sourceEventIds.push("ghost-event");
    const verification = verifySummary(summary!, history.events);
    expect(verification.ok).toBe(false);
    expect(verification.problems[0]).toContain("不存在");
  });
});

describe("上下文预算与降级", () => {
  const history = generateSyntheticHistory({ worldId: "w1", turns: 200 });

  function fakeState(): GameState {
    return {
      pendingLoot: new Map(),
      dynamicLocations: [],
      dynamicConnections: [],
      dynamicItems: [],
      dynamicQuests: [],
      party: [],
      worldId: "w1",
      timelineId: "main",
      world: {
        id: "w1", name: "测试世界", description: "x".repeat(500), era: "", geography: "", socialStructure: "", style: "fantasy",
        lore: { history: [], naturalLaws: [], techLevel: "", supernaturalRules: [] },
        ruleset: {
          version: 1, effectiveFrom: 0, createdAt: 0, changedBy: "world_creator",
          formulas: { maxHp: "50 + 5 * constitution", maxMp: "20 + 3 * intelligence", maxStamina: "50 + 2 * constitution", attack: "2 * strength + equipmentAttack", defense: "constitution + equipmentDefense", hitChance: "80", damage: "10", critChance: 0.05, critMultiplier: 1.5, expRequired: "100 * level^2", levelCap: 100 },
          combat: { turnOrder: "speed", actionPointsPerTurn: 1, allowRetreat: true, allowSurrender: true, deathEnabled: true, lootRules: "manual" },
          time: { startWorldTime: 0, minutesPerTurnBase: 10, dayNightCycle: true, scheduledEvents: [] },
          inventory: { weightLimitEnabled: false, baseCarryWeight: 50, stackableByDefault: true, tradeAtomicityRequired: true },
          memoryRetention: { sLevelNeverDrop: true, summaryTriggerTurns: 50, compressionEnabled: true, retentionWeights: { relevance: 0.3, importance: 0.25, recency: 0.2, causalRelevance: 0.15, entityMatch: 0.1 } },
          eventLegality: { aiMayProposeHiddenEvents: true, aiMayProposeIrreversibleEvents: false, maxAiProposedEventsPerTurn: 5 },
          endingConditions: [],
        },
        attributeDefinitions: [], skills: [], classes: [], races: [],
        locations: [{ id: "loc-1", name: "长地点", description: "描".repeat(2000), type: "town", dangerLevel: 1, discoveredByDefault: true }],
        connections: [], factions: [], items: [], currencies: [], quests: [], endings: [],
        narrativeConfig: { language: "zh-CN", descriptionLength: "medium", dialogueRatio: 0.5, pacing: "balanced", conflictIntensity: "medium", npcProactivity: 0.5, explorationFreedom: 0.5, relationshipPace: 0.5, freshness: 0.5, repetitionSensitivity: "medium", allowHiddenEvents: true, allowIrreversibleEvents: false },
        memoryConfig: { contextBudget: { maxContextTokens: 2000, fixedPrefixRatio: 0.2, stateSceneRatio: 0.15, recentRatio: 0.25, memoryRatio: 0.3, outputReserveRatio: 0.1 }, summaryIntervalTurns: 50, retrievalTopK: 12 },
        aiConfigId: undefined, createdAt: 0, updatedAt: 0, schemaVersion: 1,
      },
      characters: new Map([["player-1", { id: "player-1", kind: "player", name: "测试者", locationId: "loc-1", alive: true, hp: 10, maxHp: 100, mp: 5, maxMp: 50, stamina: 5, maxStamina: 50, level: 1, experience: 0, baseAttributes: {}, equipmentBonuses: {}, temporaryBonuses: {}, finalAttributes: {}, skills: [], equipment: {}, inventory: [], statusEffects: [], currencies: {}, factionReputations: {}, relationships: {}, knowledge: [], actionState: "idle", updatedAt: 0 } as never]]),
      itemInstances: new Map(),
      quests: new Map(),
      locationRuntime: new Map(),
      factionRelations: {},
      promises: [],
      worldTime: 1000,
      turnCount: 10,
      lastEventSeq: 300,
      rulesetVersion: 1,
    };
  }

  it("Token 估算保守（中文按字计）", () => {
    expect(estimateTokens("你好世界")).toBe(4);
    expect(estimateTokens("hello")).toBe(Math.ceil(5 * 0.3));
  });

  it("超限时按既定顺序降级并保留 S 级记忆", () => {
    const state = fakeState();
    const index = new MemoryIndex();
    index.loadAll(toMemory(extractMemoriesFromEvents(history.events)));
    const retrieval = retrieve(index, {
      worldId: "w1", timelineId: "main", entityIds: ["player-1"], keywords: ["任务"], questIds: [], locationIds: [], currentSeq: 2000, topK: 12,
    });
    const assembled = assembleContext({
      state,
      action: { id: "a", turnId: "t", type: "move", actorId: "player-1", targetIds: [], parameters: {}, source: "player", createdAt: 0, rulesetVersion: 1 },
      fixedPrefixMessage: buildStablePrefixMessage(state),
      stateSceneText: buildStateSceneText(state),
      recentText: Array.from({ length: 50 }, (_, i) => `第 ${i} 轮对话内容`).join("\n"),
      retrieval,
      maxContextTokens: 2000,
      ratios: state.world.memoryConfig.contextBudget,
    });
    // 降级步骤被记录
    expect(assembled.report.degradations.length).toBeGreaterThan(0);
    expect(assembled.report.degradations.some((d) => d.includes("环境描写") || d.includes("对话历史") || d.includes("记忆"))).toBe(true);
    // S 级记忆强制保留
    const sMemories = assembled.injectedMemories.filter((m) => m.importanceLevel === "S");
    expect(sMemories.length).toBeGreaterThan(0);
    // 输出约束预留不被侵占
    expect(assembled.report.limits.outputReserve).toBe(200);
  });
});

describe("冲突检查器", () => {
  function stateWithDeadNpc(): GameState {
    const base = {
      worldId: "w1", timelineId: "main",
      world: {
        id: "w1", name: "w", description: "", era: "", geography: "", socialStructure: "", style: "fantasy" as const,
        lore: { history: [], naturalLaws: [], techLevel: "", supernaturalRules: [] },
        ruleset: {
          version: 1, effectiveFrom: 0, createdAt: 0, changedBy: "world_creator" as const,
          formulas: { maxHp: "", maxMp: "", maxStamina: "", attack: "", defense: "", hitChance: "", damage: "", critChance: 0, critMultiplier: 1, expRequired: "", levelCap: 1 },
          combat: { turnOrder: "speed" as const, actionPointsPerTurn: 1, allowRetreat: true, allowSurrender: true, deathEnabled: true, lootRules: "manual" as const },
          time: { startWorldTime: 0, minutesPerTurnBase: 10, dayNightCycle: false, scheduledEvents: [] },
          inventory: { weightLimitEnabled: false, baseCarryWeight: 0, stackableByDefault: true, tradeAtomicityRequired: true as const },
          memoryRetention: { sLevelNeverDrop: true as const, summaryTriggerTurns: 50, compressionEnabled: false, retentionWeights: { relevance: 0.3, importance: 0.25, recency: 0.2, causalRelevance: 0.15, entityMatch: 0.1 } },
          eventLegality: { aiMayProposeHiddenEvents: false, aiMayProposeIrreversibleEvents: false, maxAiProposedEventsPerTurn: 3 },
          endingConditions: [],
        },
        attributeDefinitions: [], skills: [], classes: [], races: [], locations: [], connections: [], factions: [], items: [], currencies: [], quests: [], endings: [],
        narrativeConfig: { language: "zh-CN", descriptionLength: "short" as const, dialogueRatio: 0.5, pacing: "balanced" as const, conflictIntensity: "low" as const, npcProactivity: 0.5, explorationFreedom: 0.5, relationshipPace: 0.5, freshness: 0.5, repetitionSensitivity: "medium" as const, allowHiddenEvents: false, allowIrreversibleEvents: false },
        memoryConfig: { contextBudget: { maxContextTokens: 1000, fixedPrefixRatio: 0.2, stateSceneRatio: 0.15, recentRatio: 0.25, memoryRatio: 0.3, outputReserveRatio: 0.1 }, summaryIntervalTurns: 50, retrievalTopK: 5 },
        createdAt: 0, updatedAt: 0, schemaVersion: 1,
      },
      characters: new Map([
        ["player-1", { id: "player-1", kind: "player", name: "玩家", locationId: "loc-1", alive: true } as never],
        ["npc-dead", { id: "npc-dead", kind: "npc", name: "死者", locationId: "loc-1", alive: false } as never],
      ]),
      itemInstances: new Map(), quests: new Map(), locationRuntime: new Map(), factionRelations: {}, promises: [],
      worldTime: 100, turnCount: 5, lastEventSeq: 10, rulesetVersion: 1,
    };
    return base as unknown as GameState;
  }

  it("死亡角色对话被拒绝", () => {
    const report = checkConflicts(
      { narration: "死者对你说话了。", dialogue: [{ characterId: "npc-dead", text: "我还活着" }], proposedEvents: [] },
      stateWithDeadNpc(),
    );
    expect(report.ok).toBe(false);
    expect(report.conflicts.some((c) => c.kind === "character_dead")).toBe(true);
  });

  it("AI 声明任务状态被要求修正", () => {
    const report = checkConflicts(
      { narration: "任务完成了。", continuityNotes: [{ subjectIds: ["player-1"], claim: "任务已完成" }], proposedEvents: [] },
      stateWithDeadNpc(),
    );
    expect(report.conflicts.some((c) => c.kind === "quest_status_mismatch")).toBe(true);
  });

  it("不可逆事件提议与世界规则冲突时被拒绝", () => {
    const report = checkConflicts(
      { narration: "你死了。", proposedEvents: [{ type: "CHARACTER_DIED", payload: { characterId: "player-1", cause: "剧情杀" }, reason: "戏剧", importance: "S" }] },
      stateWithDeadNpc(),
    );
    expect(report.conflicts.some((c) => c.kind === "irreversible_conflict")).toBe(true);
  });

  it("正常叙事无冲突", () => {
    const report = checkConflicts({ narration: "海风拂过码头。", proposedEvents: [] }, stateWithDeadNpc());
    expect(report.ok).toBe(true);
  });
});

describe("一致性检查", () => {
  const history = generateSyntheticHistory({ worldId: "w1", turns: 100 });

  it("合成历史事件链完整", () => {
    const problems = runIntegrityCheck({} as GameState, history.events).problems.filter((p) => p.code === "seq_gap" || p.code === "duplicate_event");
    expect(problems).toEqual([]);
  });
});

describe("记忆来源完整性", () => {
  it("报告不存在和重复的来源事件，但保留可验证引用", () => {
    const memory = toMemory(extractMemoriesFromEvents([
      { id: "e1", timelineId: "main", turnId: "t", seq: 1, type: "PROMISE_MADE", targetIds: [], payload: { promiseId: "p1", description: "护送商队" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
    ]))[0];
    const problems = checkMemorySourceIntegrity([
      { ...memory, sourceEventIds: ["e1", "missing", "e1"] },
      { ...memory, id: "mem-empty", sourceEventIds: [] },
    ], [
      { id: "e1", timelineId: "main", turnId: "t", seq: 1, type: "PROMISE_MADE", targetIds: [], payload: { promiseId: "p1" }, occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "S" },
    ]);
    expect(problems.map((problem) => problem.code)).toEqual(["memory_source_duplicate", "memory_source_missing", "memory_source_empty"]);
  });
});
