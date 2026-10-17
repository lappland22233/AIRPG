/**
 * 风格控制器：把世界的叙事配置转化为 Prompt 中的风格指令。
 */

import type { NarrativeConfig } from "@/types/world";

const LENGTH_TOKENS: Record<NarrativeConfig["descriptionLength"], string> = {
  short: "每段叙述控制在 150 字以内",
  medium: "每段叙述约 300 字",
  long: "每段叙述可展开到 500 字左右",
};

const PACING_DIRECTIVES: Record<NarrativeConfig["pacing"], string> = {
  slow: "放慢节奏：充分展开细节、氛围与内心活动",
  balanced: "节奏均衡：叙事、对话与推进交替",
  fast: "加快节奏：压缩过渡，直接呈现关键变化",
};

const INTENSITY_DIRECTIVES: Record<NarrativeConfig["conflictIntensity"], string> = {
  low: "冲突温和：以日常摩擦与选择为主",
  medium: "冲突适中：张弛交替",
  high: "冲突强烈：危机与对立频繁出现",
};

/** 生成风格指令（进入动态上下文之后的导演分区） */
export function styleDirectives(config: NarrativeConfig): string {
  const lines: string[] = [
    `【文风】${LENGTH_TOKENS[config.descriptionLength]}。`,
    `对话占比约 ${Math.round(config.dialogueRatio * 100)}%，其余为描写与动作。`,
    PACING_DIRECTIVES[config.pacing] + "。",
    INTENSITY_DIRECTIVES[config.conflictIntensity] + "。",
  ];
  if (config.npcProactivity >= 0.7) lines.push("NPC 主动：角色会主动搭话、提议、干预。");
  else if (config.npcProactivity <= 0.3) lines.push("NPC 内敛：多数角色等待玩家开口。");
  if (config.explorationFreedom >= 0.7) lines.push("鼓励自由探索：环境细节与可互动物丰富。");
  if (config.freshness >= 0.7) lines.push("追求新鲜表达：避免套路化句式与重复意象。");
  return lines.join("\n");
}
