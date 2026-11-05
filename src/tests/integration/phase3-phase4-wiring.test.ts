import { describe, expect, it } from "vitest";
import { checkConflicts } from "@/modules/memory/conflict-checker";
import { scoreNarrative } from "@/modules/narrative/quality-scorer";
import { buildSummaryLayer, SUMMARY_LAYER_SHARE } from "@/modules/ai/context-builder";
import { memoryToolBudget } from "@/modules/ai/agent-tools";
import { filterCorrectionsForTimeline } from "@/modules/memory/error-correction-service";
import { decideDegradeDecision, applyDegrade } from "@/modules/narrative/retry-manager";
import { verifyNarration } from "@/modules/narrative/narration-guard";
import { testWorld } from "@/tests/helpers/engine-test-utils";
import { createEmptyState } from "@/modules/engine/game-state";
import { createPlayerCharacter } from "@/modules/engine/character-factory";
import type { SummaryRecord, AIStoryResponse, MemoryPromptCorrection } from "@/types";

describe("阶段三四交叉接线集成验证（Task #23）", () => {
  it("1. 真实 proposedEvents 触发物品未持有冲突并被 checkConflicts 拦截", () => {
    const world = testWorld();
    const state = createEmptyState(world, "main");
    const player = createPlayerCharacter(world, { name: "测试者", startLocationId: world.locations[0].id });
    state.characters.set(player.id, player);

    // 玩家未持有 world.items[0]，但该物品在世界中合法存在
    const response: AIStoryResponse = {
      narration: "测试者喝下了药水。",
      dialogue: [],
      proposedEvents: [
        {
          type: "ITEM_CONSUMED",
          actorId: player.id,
          payload: { itemId: world.items[0].id, characterId: player.id },
          reason: "测试喝药水",
          importance: "B",
        },
      ],
    };

    const report = checkConflicts(response, state);
    expect(report.ok).toBe(false);
    expect(report.conflicts.some(c => c.kind === "item_not_owned" && c.action === "reject")).toBe(true);
  });

  it("2. consistency 随权威事实冲突数递减（无冲突=1，每冲突-0.5）", () => {
    const action = { type: "talk", parameters: {} };
    const repetition = { overall: 0, findings: [], needsRetry: false };

    const score0 = scoreNarrative({
      narration: "旅者来到码头，海风轻抚着面庞。",
      action,
      conflictCount: 0,
      repetition,
      producedNewEvents: 1,
      progressedGoals: false,
      distinctSpeakers: 0,
      targetLength: 200,
      hasDialogueChannel: false,
      dialogueLineCount: 0,
      configuredDialogueRatio: 0.3,
    });
    expect(score0.consistency).toBe(1);

    const score1 = scoreNarrative({
      narration: "旅者来到码头，海风轻抚着面庞。",
      action,
      conflictCount: 1,
      repetition,
      producedNewEvents: 1,
      progressedGoals: false,
      distinctSpeakers: 0,
      targetLength: 200,
      hasDialogueChannel: false,
      dialogueLineCount: 0,
      configuredDialogueRatio: 0.3,
    });
    expect(score1.consistency).toBe(0.5);

    const score2 = scoreNarrative({
      narration: "旅者来到码头，海风轻抚着面庞。",
      action,
      conflictCount: 2,
      repetition,
      producedNewEvents: 1,
      progressedGoals: false,
      distinctSpeakers: 0,
      targetLength: 200,
      hasDialogueChannel: false,
      dialogueLineCount: 0,
      configuredDialogueRatio: 0.3,
    });
    expect(score2.consistency).toBe(0);
  });

  it("3. 远期历史摘要层 buildSummaryLayer 遵守 token 预算、优先保留较近摘要、无摘要零开销", () => {
    // 无摘要：零开销
    const empty = buildSummaryLayer([], 500);
    expect(empty.text).toBe("");
    expect(empty.included).toHaveLength(0);
    expect(empty.tokens).toBe(0);

    const summaries: SummaryRecord[] = [
      {
        id: "s1",
        worldId: "w1",
        timelineId: "main",
        turnRange: ["t1", "t5"],
        sourceEventIds: [],
        fromSeq: 1,
        toSeq: 50,
        content: "早期在灰港与老渔夫相识，得知海怪传说。" + "细节".repeat(100),
        keyFacts: ["老渔夫是关键线人"],
        createdAt: 1000,
      },
      {
        id: "s2",
        worldId: "w1",
        timelineId: "main",
        turnRange: ["t6", "t10"],
        sourceEventIds: [],
        fromSeq: 51,
        toSeq: 100,
        content: "中期出海遭遇风暴，被迫停靠海盗湾。" + "航海".repeat(100),
        keyFacts: ["海盗湾港口关闭"],
        createdAt: 2000,
      },
      {
        id: "s3",
        worldId: "w1",
        timelineId: "main",
        turnRange: ["t11", "t15"],
        sourceEventIds: [],
        fromSeq: 101,
        toSeq: 150,
        content: "近期在海盗湾集市购得航海图，结识了船长。" + "交涉".repeat(100),
        keyFacts: ["拿到航海图"],
        createdAt: 3000,
      },
    ];

    // 预算充足时全量注入并按 seq 升序排列
    const full = buildSummaryLayer(summaries, 5000);
    expect(full.included).toHaveLength(3);
    expect(full.included[0].fromSeq).toBe(1);
    expect(full.included[2].fromSeq).toBe(101);

    // 较小预算时丢弃较早的 s1/s2，优先保留最近的 s3
    const tight = buildSummaryLayer(summaries, 300);
    expect(tight.included.length).toBeLessThan(3);
    expect(tight.included[tight.included.length - 1].id).toBe("s3");
    expect(tight.dropped).toBeGreaterThan(0);
  });

  it("4. agent-tools 记忆预算 derived from effective memory preset", () => {
    const world = testWorld();
    const state = createEmptyState(world, "main");
    const budget = memoryToolBudget(state);

    expect(budget.topK).toBe(world.memoryConfig.retrievalTopK);
    expect(budget.pageLimit).toBeGreaterThanOrEqual(1);
    expect(budget.pageLimit).toBeLessThanOrEqual(20);
    expect(budget.searchChars).toBeGreaterThanOrEqual(200);
    expect(budget.readChars).toBe(4000);
  });

  it("5. filterCorrectionsForTimeline 阻断跨分支纠错污染", () => {
    const corrections: MemoryPromptCorrection[] = [
      { id: "c1", instruction: "全局通用修正", issueId: "i1", scope: "game", createdAt: 1 },
      { id: "c2", instruction: "主线修正", timelineId: "main", issueId: "i2", scope: "game", createdAt: 2 },
      { id: "c3", instruction: "分支A修正", timelineId: "branch-a", issueId: "i3", scope: "game", createdAt: 3 },
    ];

    const mainResult = filterCorrectionsForTimeline(corrections, "main");
    expect(mainResult.map(c => c.id)).toEqual(["c1", "c2"]);

    const branchResult = filterCorrectionsForTimeline(corrections, "branch-a");
    expect(branchResult.map(c => c.id)).toEqual(["c1", "c3"]);
  });

  it("6. 降级策略 decideDegradeDecision 与 applyDegrade 行为正确", () => {
    // 达标：none
    const normal = decideDegradeDecision({
      accepted: true,
      repetition: { overall: 0.1 },
    });
    expect(normal.degraded).toBe(false);
    expect(normal.strategy).toBe("none");

    // 重复严重：facts_only
    const severeRepeat = decideDegradeDecision({
      accepted: false,
      repetition: { overall: 0.9 },
    });
    expect(severeRepeat.degraded).toBe(true);
    expect(severeRepeat.strategy).toBe("facts_only");

    // 硬问题（空转）：facts_only
    const hardVague = decideDegradeDecision({
      accepted: true,
      repetition: { overall: 0.1 },
      hardIssue: true,
    });
    expect(hardVague.degraded).toBe(true);
    expect(hardVague.strategy).toBe("facts_only");

    // 普通质量未达标：shorten
    const subQuality = decideDegradeDecision({
      accepted: false,
      repetition: { overall: 0.3 },
    });
    expect(subQuality.degraded).toBe(true);
    expect(subQuality.strategy).toBe("shorten");

    // 执行降级
    const sample: AIStoryResponse = {
      narration: "第一段叙述。\n\n第二段叙述。\n\n第三段详细描写。\n\n第四段环境描写。",
      dialogue: [{ characterId: "npc-1", text: "保持不变的台词" }],
      proposedEvents: [],
    };

    const factsApplied = applyDegrade(sample, hardVague);
    expect(factsApplied.narration).toBe("");
    // 对白保持
    expect(factsApplied.dialogue).toHaveLength(1);

    const shortenApplied = applyDegrade(sample, subQuality);
    expect(shortenApplied.narration).toBe("第一段叙述。\n第二段叙述。");
  });

  it("7. 短旁白配合对话（dialogueCount > 0）时，verifyNarration 不判定为空转", () => {
    const text = "四周一片静谧，气氛微妙。"; // 无具体动作动词，长度 < 35，且无对话/事件时为空转
    const withoutDialogue = verifyNarration({
      narration: text,
      dialogueCount: 0,
      proposedEventCount: 0,
      targetLength: 100,
    });
    expect(withoutDialogue.issues.some(i => i.code === "vague")).toBe(true);

    const withDialogue = verifyNarration({
      narration: text,
      dialogueCount: 2,
      proposedEventCount: 0,
      targetLength: 100,
    });
    expect(withDialogue.issues.some(i => i.code === "vague")).toBe(false);
  });
});
