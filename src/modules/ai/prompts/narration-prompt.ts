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
  buildStateSceneText,
  narrationLengthTarget,
  NARRATION_DISCIPLINE,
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
    "【职责边界】",
    "1. 你只能叙述与提议，不能改变游戏事实。属性、物品、任务、时间、关系、生死等状态由规则引擎权威管理。",
    "2. 你通过 proposedEvents 提议状态变化，但提议不等于发生——必须经规则引擎校验结算后才会生效。",
    "3. 不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。",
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
    ? narrationSystemInstructions().replace(PLAYER_AGENCY_RULES, playerAgencyRules(state))
      .replace("不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。", "玩家可以改变剧情设定；角色、任务、物品等权威状态变化须有已提交的事件作为依据。")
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
  const rules = state.world.ruleset.eventLegality;
  return [
    "【本轮约束】",
    "- 只输出 JSON 对象，narration 为必填；**narration 中不得出现任何人物台词**。",
    `- 旁白长度约 ${target} 字；宁可短而具体，不要用氛围凑字数。`,
    `- 提议事件数不超过 ${rules.maxAiProposedEventsPerTurn} 个。`,
    rules.aiMayProposeIrreversibleEvents
      ? "- 允许提议不可逆事件（仍需玩家确认）。"
      : "- 禁止提议不可逆事件（死亡、永久失去等）。",
    "- 引用必须使用本轮权威状态快照中的既有 **id**（地点/角色/物品/任务），不要写名字或自造 id；" +
      "要给世界添新东西时，先用 LOCATION_ADDED / NPC_ADDED / ITEM_ADDED 把它落地，再在后续事件里引用它的 id。",
    "- 数值字段直接写数字（`\"amount\": 25` 而不是 `\"25\"`）；载荷里多写的字段会被忽略。",
    state.world.godMode?.enabled
      ? "- 玩家可改写世界与剧情设定；实体或数值变化须用合法事件落地，未提交的变化不可当作事实。"
      : "- 即兴空间：按需提议 LOCATION_ADDED / NPC_ADDED / ITEM_ADDED / COMPANION_RECRUITED / COMPANION_SUMMONED，只要符合世界观并给出理由即可；不要凭空改写已有设定（已死的人不会复活、没有魔法的世界不会突然出现法术）。",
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
