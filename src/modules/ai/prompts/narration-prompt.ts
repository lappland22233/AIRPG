/**
 * 旁白通道提示词（narration-v1）。
 *
 * 角色设定：**镜头记录者**。只写玩家能看见/听见/摸到的外部现象与行动结果，
 * 不写人物台词、不代言心理、不解释设定。人物开口一律交给对白通道。
 *
 * 稳定前缀（system）只含：写作纪律 + 世界规则 + 旁白 Schema + 事件类型。
 * 动态内容（玩家状态、场景、最近开场、导演指令）全部放在 user 消息里。
 */

import type { AiConfig, GameAction } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { AI_NARRATION_SCHEMA } from "../output-schema";
import { PLAYER_AGENCY_RULES, buildPlayerActionText, playerAgencyRules } from "../story-direction";
import { fnv1a32Hex } from "@/utils/hash";
import { maxOutputTokensForTask } from "../ai-config-resolver";
import {
  applyPromptVariants,
  buildStateSceneText,
  narrationLengthTarget,
  GOD_FACT_OVERRIDE_VARIANT,
  NARRATION_DISCIPLINE,
  RESPONSIBILITY_BOUNDARY_RULES,
  referenceRules,
  schemaSection,
  worldRulesSection,
  type BuiltPrompt,
  type PromptMessage,
} from "./shared";

export const NARRATION_PROMPT_VERSION = "narration-v2";

/** 旁白通道稳定系统提示词 */
export function narrationSystemInstructions(): string {
  return [
    "你是 Worldloom Engine 的镜头叙述者，负责单人文字冒险的旁白。",
    "你只记录外部现象与行动结果；人物开口由另一个通道负责，你不写台词。",
    "",
    RESPONSIBILITY_BOUNDARY_RULES,
    "",
    PLAYER_AGENCY_RULES,
    "",
    NARRATION_DISCIPLINE,
    "",
    "【输出要求】",
    "只输出一个 JSON 对象（不要 markdown 代码围栏之外的任何文字），结构见输出约束。",
    "narration 字段里不要出现引号、对话格式或「他说」；需要人物说话时，把空间留给对白通道。",
  ].join("\n");
}

/** 稳定前缀：系统提示词 + 世界规则 + 旁白 Schema */
export function buildNarrationStablePrefixMessage(state: GameState): PromptMessage {
  const instructions = state.world.godMode?.enabled
    ? applyPromptVariants(narrationSystemInstructions(), [
        { target: PLAYER_AGENCY_RULES, replacement: playerAgencyRules(state), label: "narration/PLAYER_AGENCY_RULES" },
        GOD_FACT_OVERRIDE_VARIANT,
      ])
    : narrationSystemInstructions();
  return {
    role: "system",
    content: `${instructions}\n\n${worldRulesSection(state)}\n\n${schemaSection(AI_NARRATION_SCHEMA)}`,
  };
}

/** 动态上下文：状态场景 + 最近开场（帮助模型避免重复开场句式） */
export function buildNarrationStateText(state: GameState, recentOpenings: string[] = []): string {
  const lines = [buildStateSceneText(state)];
  if (recentOpenings.length > 0) {
    lines.push(`【最近三轮开场（不得复用相同的开头类型与句式）】${recentOpenings.slice(-3).join(" ／ ")}`);
  }
  return lines.join("\n\n");
}

/** 输出约束：长度、引用、即兴空间、最大 token */
export function buildNarrationConstraintText(state: GameState, config: AiConfig): string {
  const target = narrationLengthTarget(state);
  return [
    "【本轮约束】",
    "- 只输出 JSON 对象，narration 为必填；**narration 中不得出现任何人物台词**。",
    `- 旁白长度约 ${target} 字；宁可短而具体，不要用氛围凑字数。`,
    ...referenceRules(state),
    `- 最大输出 ${maxOutputTokensForTask(config, "narration")} tokens。`,
  ].join("\n");
}

/** 组装分层旁白提示词（不含记忆检索；记忆注入见 context-builder） */
export function buildNarrationPrompt(
  state: GameState,
  action: GameAction,
  config: AiConfig,
  options: { recentOpenings?: string[] } = {},
): BuiltPrompt {
  const messages: PromptMessage[] = [
    buildNarrationStablePrefixMessage(state),
    { role: "system", content: buildNarrationConstraintText(state, config) },
    { role: "user", content: buildNarrationStateText(state) },
    ...(options.recentOpenings?.length
      ? [{ role: "user" as const, content: `【最近三轮开场（避免复用相同结构）】${options.recentOpenings.slice(-3).join(" ／ ")}` }]
      : []),
    { role: "user", content: buildPlayerActionText(action, !!state.world.godMode?.enabled) },
  ];
  return {
    messages,
    stablePrefixHash: fnv1a32Hex(messages[0].content),
    promptVersion: NARRATION_PROMPT_VERSION,
  };
}
