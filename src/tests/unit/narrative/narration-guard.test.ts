import { describe, expect, it } from "vitest";
import { cleanNarration, detectVagueness, verifyNarration } from "@/modules/narrative/narration-guard";

describe("旁白守卫：清洗", () => {
  it("去掉 markdown / 代码围栏 / JSON 残片", () => {
    const raw = "```json\n{\"narration\":\"**门轴响了一声**，灯灭了一瞬。\"}";
    const cleaned = cleanNarration(raw);
    expect(cleaned).not.toContain("```");
    expect(cleaned).not.toContain("narration");
    expect(cleaned).not.toContain("**");
    expect(cleaned).toContain("门轴响了一声");
  });

  it("按说话动词剥离引号台词（旁白不承担台词）", () => {
    const cleaned = cleanNarration("铁匠说：“今晚别出门。”门轴响了一声，风从缝里灌进来。");
    expect(cleaned).not.toContain("“");
    expect(cleaned).not.toContain("今晚别出门");
    expect(cleaned).toContain("门轴响了一声");
  });

  it("删除舞台说明括号与纯动作行", () => {
    const cleaned = cleanNarration("（他沉默了一会儿）\n他把秤砣挂回钩上。（苦笑）");
    expect(cleaned).not.toContain("沉默");
    expect(cleaned).not.toContain("苦笑");
    expect(cleaned).toContain("秤砣");
  });

  it("替换高频套话", () => {
    const cleaned = cleanNarration("空气中弥漫着铁锈味。她不禁微微一颤。");
    expect(cleaned).not.toContain("空气中弥漫");
    expect(cleaned).not.toContain("不禁微微");
    expect(cleaned).toContain("铁锈味");
  });
});

describe("旁白守卫：复核", () => {
  it("纯氛围短句判为空转（硬问题）", () => {
    const result = verifyNarration({ narration: "雾散了。", proposedEventCount: 0, targetLength: 300 });
    expect(result.ok).toBe(false);
    expect(result.issues[0].code).toBe("vague");
  });

  it("具体动作短句不判空转", () => {
    const result = verifyNarration({ narration: "老盐把腌好的鱼搬上码头。", proposedEventCount: 0, targetLength: 300 });
    expect(result.ok).toBe(true);
  });

  it("开场与最近一轮相同 → 软问题", () => {
    const result = verifyNarration({
      narration: "门轴响了一声，灯灭了。他停下手里的活。",
      proposedEventCount: 1,
      targetLength: 300,
      history: ["门轴响了一声，风灌了进来。"],
    });
    expect(result.ok).toBe(true);
    expect(result.issues.some((issue) => issue.code === "opening_repeat")).toBe(true);
  });

  it("连续多句同一种开头 → 软问题", () => {
    const result = verifyNarration({
      narration: "门轴响。门轴停了。门轴又响。门轴裂了。",
      proposedEventCount: 1,
      targetLength: 300,
    });
    expect(result.issues.some((issue) => issue.code === "sentence_start_repeat")).toBe(true);
  });

  it("detectVagueness 保留旧契约", () => {
    expect(detectVagueness({ narration: "雾散了。", dialogueCount: 0, proposedEventCount: 0 }).vague).toBe(true);
    expect(detectVagueness({ narration: "雾散了。", dialogueCount: 1, proposedEventCount: 0 }).vague).toBe(false);
  });
});
