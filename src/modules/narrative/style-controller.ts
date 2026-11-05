/**
 * 风格控制器：把世界的叙事配置转化为 Prompt 中的风格指令。
 *
 * 2026-10-20 拆分：
 * - `narrationStyleDirectives` 只讲叙述（长度/节奏/冲突/探索），不再要求对话占比；
 * - `dialogueStyleDirectives` 只讲对白密度与主动程度；
 * - `styleDirectives` 保留给单次模式（旁白 + 对白合一的旧行为）。
 */

import type { NarrativeConfig } from "@/types/world";

const LENGTH_TOKENS: Record<string, string> = {
  short: "每段叙述控制在 150 字以内",
  medium: "每段叙述约 300 字",
  long: "每段叙述可展开到 500 字左右",
};
const LENGTH_DEFAULT = LENGTH_TOKENS.medium;

const PACING_DIRECTIVES: Record<string, string> = {
  slow: "放慢节奏：给动作与交谈留空间，只展开影响玩家判断的外部细节",
  balanced: "节奏均衡：叙事、对话与推进交替",
  fast: "加快节奏：压缩过渡，直接呈现关键变化",
};
const PACING_DEFAULT = PACING_DIRECTIVES.balanced;

const INTENSITY_DIRECTIVES: Record<string, string> = {
  low: "冲突温和：以日常摩擦与选择为主",
  medium: "冲突适中：张弛交替",
  high: "冲突强烈：呈现已有对立的压力，不凭空制造袭击或强迫玩家站队",
};
const INTENSITY_DEFAULT = INTENSITY_DIRECTIVES.medium;

/** 安全读取数值配置，NaN/undefined 时返回默认值 */
function safeNum(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** 旁白通道风格指令 */
export function narrationStyleDirectives(config: NarrativeConfig): string {
  const lines: string[] = [
    `【文风】${LENGTH_TOKENS[config.descriptionLength] ?? LENGTH_DEFAULT}。`,
    (PACING_DIRECTIVES[config.pacing] ?? PACING_DEFAULT) + "。",
    (INTENSITY_DIRECTIVES[config.conflictIntensity] ?? INTENSITY_DEFAULT) + "。",
  ];
  if (safeNum(config.explorationFreedom, 0.5) >= 0.7) lines.push("鼓励自由探索：环境细节与可互动物丰富。");
  if (safeNum(config.freshness, 0.5) >= 0.7) lines.push("追求新鲜表达：避免套路化句式与重复意象。");
  lines.push("旁白不写台词；需要人物开口时留给对白通道。");
  return lines.join("\n");
}

/** 对白通道风格指令 */
export function dialogueStyleDirectives(config: NarrativeConfig): string {
  const ratio = safeNum(config.dialogueRatio, 0.4);
  const density =
    ratio <= 0.2
      ? "对白克制：角色可以简短回应，避免为凑对白强行开口。"
      : ratio >= 0.6
        ? "对白密集：角色可以主动回应，但每人仍只返回一条台词。"
        : "对白适中：自然回应，不必强行增加台词。";
  const lines = [`【对白密度】${density}`];
  const proactivity = safeNum(config.npcProactivity, 0.5);
  if (proactivity >= 0.7) lines.push("NPC 主动：可以搭话、试探、催促或提出条件；决定仍留给玩家。");
  else if (proactivity <= 0.3) lines.push("NPC 内敛：多数角色等待玩家先开口。");
  return lines.join("\n");
}

/** 单次模式（兼容）：旁白 + 对白合一的旧指令 */
export function styleDirectives(config: NarrativeConfig): string {
  const ratio = safeNum(config.dialogueRatio, 0.4);
  const lines: string[] = [
    `【文风】${LENGTH_TOKENS[config.descriptionLength] ?? LENGTH_DEFAULT}。`,
    `对话占比约 ${Math.round(ratio * 100)}%，其余为描写与动作。`,
    (PACING_DIRECTIVES[config.pacing] ?? PACING_DEFAULT) + "。",
    (INTENSITY_DIRECTIVES[config.conflictIntensity] ?? INTENSITY_DEFAULT) + "。",
  ];
  const proactivity = safeNum(config.npcProactivity, 0.5);
  if (proactivity >= 0.7) lines.push("NPC 主动：角色可以主动搭话、提议；不替玩家决定。");
  else if (proactivity <= 0.3) lines.push("NPC 内敛：多数角色等待玩家开口。");
  if (safeNum(config.explorationFreedom, 0.5) >= 0.7) lines.push("鼓励自由探索：环境细节与可互动物丰富。");
  if (safeNum(config.freshness, 0.5) >= 0.7) lines.push("追求新鲜表达：避免套路化句式与重复意象。");
  return lines.join("\n");
}
