import { describe, expect, it } from "vitest";
import {
  detectRepetition,
  buildRepetitionFeedback,
  ngrams,
  jaccard,
  normalizeText,
  openingPattern,
  type NarrativeSample,
} from "@/modules/narrative/repetition-detector";
import { detectStagnation } from "@/modules/narrative/stagnation-detector";
import { scoreNarrative, isQualityAcceptable } from "@/modules/narrative/quality-scorer";
import { computeNarrativeState, decideDirection } from "@/modules/narrative/narrative-director";
import { QualityRetryManager, applyDegrade } from "@/modules/narrative/retry-manager";
import { styleDirectives } from "@/modules/narrative/style-controller";

function sample(turnId: string, narration: string, eventTypes: string[], npcActions: string[] = []): NarrativeSample {
  return { turnId, narration, eventTypes, npcActions };
}

const cleanReport = () => ({
  overall: 0,
  findings: [],
  needsRetry: false,
});

describe("文本工具", () => {
  it("归一化去除空白与标点", () => {
    expect(normalizeText("你好，世界！ Hello")).toBe("你好世界hello");
  });

  it("Jaccard 相似度", () => {
    const a = ngrams("海雾弥漫的码头");
    const b = ngrams("海雾弥漫的码头");
    expect(jaccard(a, b)).toBe(1);
    expect(jaccard(ngrams("abc"), ngrams("xyz"))).toBe(0);
  });

  it("开场句式提取", () => {
    expect(openingPattern("海雾弥漫，你站在码头边。")).toBe("海雾弥漫你站");
  });
});

describe("重复检测：100+ 模拟叙事", () => {
  // 构造 8 类场景的模拟叙事
  const narratives: Array<{ name: string; current: NarrativeSample; history: NarrativeSample[]; expectKind?: string }> = [
    {
      name: "完全重复文本",
      current: sample("t10", "海雾弥漫，你站在码头边，远处传来钟声。", ["CHARACTER_TALKED"]),
      history: [sample("t9", "海雾弥漫，你站在码头边，远处传来钟声。", ["CHARACTER_TALKED"])],
      expectKind: "identical_text",
    },
    {
      name: "轻微改写重复",
      current: sample("t10", "海雾弥漫，你站在码头边，远处传来钟声回响。", ["CHARACTER_TALKED"]),
      history: [sample("t9", "海雾弥漫，你站在码头边，远处传来钟声。", ["CHARACTER_TALKED"])],
      expectKind: "near_duplicate",
    },
    {
      name: "相同开场句式",
      current: sample("t10", "海雾弥漫，你站在船头，海风扑面。", ["PLAYER_MOVED"]),
      history: [sample("t9", "海雾弥漫，你站在码头，远处有钟声。", ["CHARACTER_TALKED"])],
      expectKind: "opening_repeat",
    },
    {
      name: "相同 NPC 行为",
      current: sample("t10", "商人又叹了口气。", ["CHARACTER_TALKED"], ["叹气", "皱眉"]),
      history: [sample("t9", "商人面无表情。", ["CHARACTER_TALKED"], ["叹气", "皱眉"])],
      expectKind: "npc_behavior_repeat",
    },
    {
      name: "同一剧情反复",
      // plot_repeat 现在要求含当前回合在内连续 ≥3 回合相同事件组合（C13）
      current: sample("t10", "你再次检查了货箱。", ["ITEM_ACQUIRED"]),
      history: [
        sample("t8", "你翻开了货箱。", ["ITEM_ACQUIRED"]),
        sample("t9", "你检查了货箱。", ["ITEM_ACQUIRED"]),
      ],
      expectKind: "plot_repeat",
    },
    {
      name: "仅相邻两回合事件组合相同不算剧情反复（不应误判）",
      current: sample("t10", "你再次检查了货箱。", ["ITEM_ACQUIRED"]),
      history: [sample("t9", "你检查了货箱。", ["ITEM_ACQUIRED"])],
    },
    {
      name: "合理重复的固定术语（不应误判）",
      current: sample("t10", "灰鸦港的清晨，商会的钟声照常响起。", ["WORLD_TIME_ADVANCED"]),
      history: [sample("t9", "灰鸦港的黄昏，渔船的桅杆剪影细长。", ["PLAYER_MOVED"])],
    },
    {
      name: "同一事件不同演绎（不应误判）",
      current: sample("t10", "刀光闪过，雾蟹踉跄后退，甲壳上多了一道深痕。", ["DAMAGE_APPLIED"]),
      history: [sample("t9", "你侧身躲过雾蟹的钳击，反手一剑刺入它的关节。", ["DAMAGE_APPLIED"])],
    },
    {
      name: "正常推进剧情（不应误判）",
      current: sample("t10", "你推开商会大厅的门，账本散落一地。", ["PLAYER_MOVED"]),
      history: [sample("t9", "码头空无一人，缆绳在雾中摆动。", ["PLAYER_MOVED"])],
    },
  ];

  for (const scenario of narratives) {
    it(scenario.name, () => {
      const report = detectRepetition(scenario.current, scenario.history);
      if (scenario.expectKind) {
        expect(report.findings.some((f) => f.kind === scenario.expectKind)).toBe(true);
      } else {
        // 不应误判：无高相似度发现
        expect(report.findings.filter((f) => f.similarity >= 0.85)).toHaveLength(0);
      }
    });
  }

  it("常见词汇重复不误判整段重复", () => {
    const current = sample("t10", "力量与意志让你举起了沉重的闸门。", []);
    const history = [sample("t9", "力量从魔泉中涌出，意志开始动摇。", [])];
    const report = detectRepetition(current, history);
    expect(report.findings.filter((f) => f.kind === "near_duplicate")).toHaveLength(0);
  });

  it("100 条连续正常叙事的重复度保持低位", () => {
    const openings = ["晨光", "钟声", "潮水", "脚步声", "雾", "灯", "雨", "风"];
    const history: NarrativeSample[] = [];
    for (let i = 0; i < 100; i++) {
      const text = `${openings[i % openings.length]}${i}：第 ${i} 段独特的情节展开，角色面临新的抉择与后果。`;
      history.push(sample(`t${i}`, text, i % 3 === 0 ? ["PLAYER_MOVED"] : ["CHARACTER_TALKED"]));
    }
    const current = sample("t100", "尾声：一切尘埃落定。", ["QUEST_COMPLETED"]);
    const report = detectRepetition(current, history);
    expect(report.overall).toBeLessThan(0.5);
    expect(report.needsRetry).toBe(false);
  });
});

describe("停滞检测", () => {
  it("连续无状态变化回合被识别", () => {
    const history: NarrativeSample[] = [
      sample("t1", "a", ["PLAYER_MOVED"]),
      sample("t2", "b", ["CHARACTER_TALKED"]),
      sample("t3", "c", ["WORLD_TIME_ADVANCED"]),
      sample("t4", "d", ["CHARACTER_TALKED"]),
      sample("t5", "e", ["CHARACTER_TALKED"]),
    ];
    const report = detectStagnation(history, 4, ["找到失踪者"]);
    expect(report.isStagnant).toBe(true);
    expect(report.stagnantTurns).toBe(4);
    expect(report.suggestions.join("")).toContain("找到失踪者");
  });

  it("有状态变化时不算停滞", () => {
    const history: NarrativeSample[] = [sample("t1", "a", ["CHARACTER_TALKED"]), sample("t2", "b", ["ITEM_ACQUIRED"])];
    expect(detectStagnation(history, 4).isStagnant).toBe(false);
  });
});

describe("质量评分", () => {
  const baseInput = {
    narration: "你推开大门，灰尘在光线中飞舞。",
    action: { type: "move", parameters: { toLocationId: "loc-1" } },
    conflictCount: 0,
    repetition: cleanReport(),
    producedNewEvents: 3,
    progressedGoals: true,
    distinctSpeakers: 2,
    lengthMatch: true,
    dialogueRatio: 0.4,
    configuredDialogueRatio: 0.45,
  };

  it("高质量叙事得分高", () => {
    const score = scoreNarrative(baseInput);
    expect(score.overall).toBeGreaterThan(0.7);
    expect(isQualityAcceptable(score)).toBe(true);
  });

  it("冲突与重复拉低分数", () => {
    const score = scoreNarrative({
      ...baseInput,
      conflictCount: 2,
      repetition: { overall: 0.9, findings: [{ kind: "identical_text", similarity: 1, detail: "x" }], needsRetry: true },
    });
    expect(score.overall).toBeLessThan(0.55);
    expect(isQualityAcceptable(score)).toBe(false);
  });
});

describe("叙事导演", () => {
  const state = {
    world: {
      narrativeConfig: { pacing: "balanced" as const },
      ruleset: {},
    },
    characters: new Map([
      ["p1", { id: "p1", kind: "player" as const, name: "玩家", locationId: "loc-1", alive: true }],
      ["n1", { id: "n1", kind: "npc" as const, name: "商人", locationId: "loc-1", alive: true }],
    ]),
    quests: new Map([
      ["q1", { id: "q1", title: "雾中的失踪者", status: "active" as const, stage: 0, objectives: [{ objectiveId: "o1", description: "搜查码头", required: 1, current: 0, completed: false, type: "reach" as const }] }],
    ]),
    worldTime: 1000,
    lastEventSeq: 10,
  } as unknown as import("@/modules/engine/game-state").GameState;

  it("交谈行动选择对话/情绪模式", () => {
    const ns = computeNarrativeState(state, [], { type: "talk", parameters: {} });
    const decision = decideDirection(ns, { type: "talk", parameters: {} }, []);
    expect(["dialogue", "emotion"]).toContain(decision.mode);
    expect(decision.directive).toContain("叙事模式");
    expect(decision.directive).toContain("未解决问题");
  });

  it("攻击行动选择战斗模式", () => {
    const ns = computeNarrativeState(state, [], { type: "attack", parameters: {} });
    const decision = decideDirection(ns, { type: "attack", parameters: {} }, []);
    expect(decision.mode).toBe("combat");
  });

  it("连续探索后保持探索模式并提示反模板", () => {
    const ns = computeNarrativeState(state, [], { type: "move", parameters: {} });
    const history = [sample("t1", "a", ["PLAYER_MOVED"]), sample("t2", "b", ["PLAYER_MOVED"])];
    const decision = decideDirection(ns, { type: "move", parameters: {} }, history);
    expect(decision.mode).toBe("exploration");
    expect(decision.directive).toContain("反模板");
  });
});

describe("质量重试", () => {
  const makeOutcome = (quality: number, repetitionOverall: number) => ({
    response: { narration: "测试叙事", proposedEvents: [] } as never,
    quality: {
      overall: quality, relevance: quality, consistency: quality, novelty: quality, newInfo: quality,
      progression: quality, characterVoice: quality, repetitionPenalty: repetitionOverall, styleMatch: quality,
    },
    repetition: { overall: repetitionOverall, findings: [], needsRetry: repetitionOverall >= 0.85 },
  });

  it("首次不达标时重试，复用结构化反馈", async () => {
    const manager = new QualityRetryManager({ maxRetries: 2, acceptThreshold: 0.55 });
    const feedbacks: (string | null)[] = [];
    let callCount = 0;
    const { attempts, final } = await manager.run(async (feedback) => {
      feedbacks.push(feedback);
      callCount += 1;
      if (callCount <= 2) return makeOutcome(0.3, 0.9); // 低分高重复
      return makeOutcome(0.8, 0.1);
    });
    expect(attempts.length).toBeGreaterThan(1);
    expect(final.accepted).toBe(true);
    expect(feedbacks[0]).toBeNull();
    expect(feedbacks[1]).toContain("质量问题");
  });

  it("重试耗尽后降级", async () => {
    const manager = new QualityRetryManager({ maxRetries: 2, acceptThreshold: 0.9 });
    const { final, degrade } = await manager.run(async () => makeOutcome(0.3, 0.95));
    expect(final.accepted).toBe(false);
    expect(degrade.degraded).toBe(true);
    expect(degrade.strategy).toBe("facts_only");
    const degraded = applyDegrade({ narration: "很长\n的\n叙事", proposedEvents: [] } as never, degrade);
    expect(degraded.narration).toBe("");
  });
});

describe("风格控制", () => {
  it("生成风格指令", () => {
    const directives = styleDirectives({
      language: "zh-CN", descriptionLength: "medium", dialogueRatio: 0.45, pacing: "balanced",
      conflictIntensity: "medium", npcProactivity: 0.8, explorationFreedom: 0.5, relationshipPace: 0.5,
      freshness: 0.7, repetitionSensitivity: "medium", allowHiddenEvents: true, allowIrreversibleEvents: false,
    });
    expect(directives).toContain("300 字");
    expect(directives).toContain("NPC 主动");
    expect(directives).toContain("新鲜表达");
  });
});
