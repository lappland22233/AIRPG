/**
 * 质量重试反馈（2026-10-20 新增）。
 *
 * 修前 `QualityRetryManager` 只把 `buildRepetitionFeedback` 当反馈：
 * 没有重复 findings 时返回空串，但质量分不达标仍会重试——等于把**完全相同的 messages**
 * 再发两次。这里按「最低分项 + 复核问题」生成具体改写指令；没有任何可执行反馈时返回空串，
 * 调用方据此立即停止重试。
 */

import type { QualityScore } from "@/types";
import type { RepetitionReport } from "./repetition-detector";
import { buildRepetitionFeedback } from "./repetition-detector";
import type { NarrationIssue } from "./narration-guard";

/** 叙事质量反馈：只列可执行的修改方向，不重复整篇文本 */
export function buildNarrationFeedback(input: {
  repetition: RepetitionReport;
  quality: QualityScore;
  issues?: NarrationIssue[];
}): string {
  const sections: string[] = [];
  const repetition = buildRepetitionFeedback(input.repetition);
  if (repetition) sections.push(repetition);

  const allIssues = (input.issues ?? []).slice(0, 4);
  if (allIssues.length > 0) {
    const hardIssues = allIssues.filter((i) => i.severity === "hard");
    const softIssues = allIssues.filter((i) => i.severity === "soft");
    const lines = ["【旁白问题】"];
    if (hardIssues.length > 0) {
      lines.push("严重违规（必须立即修正）：");
      lines.push(...hardIssues.map((i) => `- [严重] ${i.detail}`));
      lines.push("要求：坚决归还玩家自主权，不代替玩家做决定或心理活动；保持事实与已发生事件不变。");
    }
    if (softIssues.length > 0) {
      lines.push("表达缺陷：");
      lines.push(...softIssues.map((i) => `- ${i.detail}`));
      if (hardIssues.length === 0) {
        lines.push("要求：保持事实与已发生事件不变，只改表达方式；不要新增事件或人物。");
      }
    }
    sections.push(lines.join("\n"));
  }

  // 最低分项：只在明显偏低时给指令，避免为 0.01 的差距反复重写
  const dimensions: Array<{ key: keyof QualityScore; label: string; hint: string }> = [
    { key: "relevance", label: "相关性", hint: "贴着玩家本轮的动作为写：谁做了什么、结果是什么，不要跑题。" },
    { key: "novelty", label: "差异性", hint: "换一种信息呈现方式：换开头、换视角距离、换具体细节，不要复用上一轮的句式。" },
    { key: "newInfo", label: "新信息", hint: "至少交代一个此前不知道的具体事实或变化（物件、位置、状态、时间压力）。" },
    { key: "progression", label: "推进感", hint: "让本轮产生可验证的后果；如果确实没有推进，用一句话点明卡在哪里。" },
    { key: "styleMatch", label: "文风", hint: "按目标字数与节奏重写：短句与长句交替，删掉纯氛围段落。" },
  ];
  const low = dimensions
    .map((dimension) => ({ ...dimension, value: Number(input.quality[dimension.key] ?? 1) }))
    .filter((dimension) => dimension.value < 0.5)
    .sort((a, b) => a.value - b.value)
    .slice(0, 2);
  if (low.length > 0) {
    sections.push(
      [
        "【本轮评分偏低】",
        ...low.map((dimension) => `- ${dimension.label}（${dimension.value.toFixed(2)}）：${dimension.hint}`),
      ].join("\n"),
    );
  }

  if (sections.length === 0) return "";
  return [
    "【重写要求】下面是本轮草稿的问题清单。保持权威事实不变，只重写旁白：",
    ...sections,
    "不要解释你在做什么，不要输出清单之外的内容。",
  ].join("\n\n");
}

/** 对白反馈：把被拒原因压缩成可执行指令（用于一次对白重试） */
export function buildDialogueFeedback(rejections: Array<{ reason: string }>): string {
  if (rejections.length === 0) return "";
  return [
    "【对白重写要求】上一版台词有以下问题：",
    ...rejections.slice(0, 4).map((item) => `- ${item.reason}`),
    "只重写有问题的台词；保持旁白与已发生事实不变，不要新增角色，不要复述旁白。",
  ].join("\n");
}
