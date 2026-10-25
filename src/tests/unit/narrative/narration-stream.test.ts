import { describe, expect, it } from "vitest";
import { extractNarrationString, NarrationStreamExtractor } from "@/modules/narrative/narration-stream";

describe("流式旁白抽取", () => {
  it("只抽出 narration 字段的字符串值（未闭合也返回已解码部分）", () => {
    expect(extractNarrationString('{"narration":"雾散')).toBe("雾散");
    expect(extractNarrationString('{"narration":"雾散了。","proposedEvents":[]}')).toBe("雾散了。");
  });

  it("没有 narration 字段时返回 null", () => {
    expect(extractNarrationString('{"dialogue":[]}')).toBeNull();
    expect(extractNarrationString("plain text")).toBeNull();
  });

  it("增量 push 不重复吐字", () => {
    const extractor = new NarrationStreamExtractor();
    expect(extractor.push('{"narration":"门轴')).toBe("门轴");
    expect(extractor.push("响了一声。")).toBe("响了一声。");
    expect(extractor.push('","proposedEvents":[]}')).toBe("");
    expect(extractor.text).toBe("门轴响了一声。");
  });

  it("解码转义字符（\\n 与 \\uXXXX），不把未完成的 \\u 提前吐出", () => {
    const extractor = new NarrationStreamExtractor();
    expect(extractor.push('{"narration":"第一行\\n')).toBe("第一行\n");
    expect(extractor.push("\\u7b2")).toBe("");
    expect(extractor.push("c\\u4e8c\\u884c")).toBe("第二行");
  });
});
