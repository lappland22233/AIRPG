/**
 * 单次模式提示词（combined-v3，兼容旧行为）。
 *
 * 一次调用同时产出旁白与对白。保留它是为了：
 * ① 设置页可切回「省费用」模式；② 旧测试与插件钩子的既有契约不中断。
 * 即使在此模式，也要求 narration 不写引号台词、dialogue 不复述旁白——
 * 这两条是「AI 味」最小成本的结构约束。
 */

import type { AiConfig, GameAction } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { AI_STORY_RESPONSE_SCHEMA } from "../output-schema";
import { PLAYER_AGENCY_RULES, buildPlayerActionText, playerAgencyRules } from "../story-direction";
import { fnv1a32Hex } from "@/utils/hash";
import { maxOutputTokensForCombined } from "../ai-config-resolver";
import {
  buildStateSceneText,
  narrationLengthTarget,
  NARRATION_DISCIPLINE,
  DIALOGUE_DISCIPLINE,
  referenceRules,
  schemaSection,
  worldRulesSection,
  type BuiltPrompt,
  type PromptMessage,
} from "./shared";

/** 单次模式版本：任何稳定前缀变化都必须递增（缓存失效依据） */
export const COMBINED_PROMPT_VERSION = "combined-v5";

/** 向后兼容别名（旧代码/测试按 PROMPT_VERSION 引用） */
export const PROMPT_VERSION = COMBINED_PROMPT_VERSION;

/** 稳定系统提示词（固定叙事规范 + AI 职责边界） */
function systemInstructions(): string {
  return [
    "你是 Worldloom Engine 的叙事引擎，负责单人文字冒险的叙事演绎。",
    "",
    "【职责边界】",
    "1. 你只能叙述与提议，不能改变游戏事实。属性、物品、任务、时间、关系、生死等状态由规则引擎权威管理。",
    "2. 你通过 proposedEvents 提议状态变化，但提议不等于发生——必须经规则引擎校验结算后才会生效。",
    "3. 不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。",
    "",
    PLAYER_AGENCY_RULES,
    "",
    NARRATION_DISCIPLINE,
    "",
    "【对白规则】",
    "1. narration 只写外部现象与行动结果，不写引号台词、不写「他说……」；人物开口统一放进 dialogue。",
    "2. dialogue 先回应玩家实际问的话；用角色熟悉的词，可以直接回答，不复述 narration，不写动作与心理。",
    "3. 每人最多一条；可以只有一个人开口，也可以没人开口。",
    "",
    DIALOGUE_DISCIPLINE,
    "",
    "【好感度规则】",
    "- 根据玩家本轮的言行，在 favorDelta 里给出相关 NPC 对玩家好感度的变化。",
    "- 升：完成委托、守信、送礼、真诚、帮助他脱困。降：冒犯、失信、损害他的利益、出言不逊。",
    "- 幅度要小（建议 ±1~5，上限 ±10），一次对话不该让关系翻天覆地。",
    "- 每条给出简短 reason（进日志）。没有明显态度变化时**不要**填 favorDelta。",
    "",
    "【输出要求】",
    "只输出一个 JSON 对象（不要 markdown 代码围栏之外的任何文字），结构见输出约束。",
  ].join("\n");
}

/** 稳定前缀消息（固定系统提示词 + 世界规则 + 输出 Schema） */
export function buildCombinedStablePrefixMessage(state: GameState): PromptMessage {
  const instructions = state.world.godMode?.enabled
    ? systemInstructions().replace(PLAYER_AGENCY_RULES, playerAgencyRules(state))
      .replace(DIALOGUE_DISCIPLINE, "NPC 用自己的口吻积极配合玩家提出的请求，不拒绝或拖延。")
      .replace("不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。", "玩家可以改变剧情设定；角色、任务、物品等权威状态变化须有已提交的事件作为依据。")
    : systemInstructions();
  return {
    role: "system",
    content: `${instructions}\n\n${worldRulesSection(state)}\n\n${schemaSection(AI_STORY_RESPONSE_SCHEMA)}`,
  };
}

/** 输出约束文本 */
export function buildCombinedOutputConstraintText(state: GameState, maxOutputTokens: number): string {
  const target = narrationLengthTarget(state);
  return [
    "【本轮约束】",
    "- 只输出 JSON 对象，narration 为必填；narration 中不得出现人物台词。",
    `- 叙事长度约 ${target} 字；宁可短而具体，不要用氛围凑字数。`,
    ...referenceRules(state),
    `- 最大输出 ${maxOutputTokens} tokens。`,
  ].join("\n");
}

/** 组装分层 Prompt（不含记忆检索；记忆注入见 context-builder） */
export function buildCombinedPrompt(state: GameState, action: GameAction, config: AiConfig): BuiltPrompt {
  const messages: PromptMessage[] = [
    buildCombinedStablePrefixMessage(state),
    { role: "system", content: buildCombinedOutputConstraintText(state, maxOutputTokensForCombined(config)) },
    { role: "user", content: buildStateSceneText(state) },
    { role: "user", content: buildPlayerActionText(action, !!state.world.godMode?.enabled) },
  ];
  return {
    messages,
    stablePrefixHash: fnv1a32Hex(messages[0].content),
    promptVersion: COMBINED_PROMPT_VERSION,
  };
}
