/** Structured action planning for custom NPC conversations. */

import type { GameAction } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import type { NarrativeSample } from "@/modules/narrative/repetition-detector";
import { PLAYER_AGENCY_RULES, buildPlayerActionText, playerAgencyRules } from "../story-direction";
import { AI_INTERACTION_SCHEMA } from "../output-schema";
import { buildStateSceneText, schemaSection, worldRulesSection, applyPromptVariants, type BuiltPrompt, type PromptMessage } from "./shared";
import { fnv1a32Hex } from "@/utils/hash";

export const INTERACTION_PROMPT_VERSION = "interaction-v1";

export function interactionSystemInstructions(): string {
  return [
    "你是 Worldloom Engine 的交谈行动规划 agent，只负责把玩家的自定义交谈与 NPC 已表达的态度转成结构化行动提议。",
    "不写旁白或台词；不要把想象、猜测、邀请或交易意向当作已经成功。只输出符合 Schema 的 JSON。",
    "游戏状态只能由本地规则引擎改变：NPC 到场/换地点用 NPC_ADDED / NPC_MOVED；NPC 明确接受玩家的同行请求时可提议 COMPANION_RECRUITED；其他结果必须使用登记的 proposedEvents。",
    "只有 NPC 已明确同意且条款清楚时才提议状态变更。战斗、交易、移动等需要玩家决定的后续行动只放入 suggestedChoices，点击由玩家确认。",
    "事实、行动与工具参数先按世界状态校验；不要伪造角色、物品、地点、路线、交易资产或世界规则。没有可确定的状态变化时返回空 proposedEvents。",
    "",
    PLAYER_AGENCY_RULES,
  ].join("\n");
}

export function buildInteractionStablePrefixMessage(state: GameState): PromptMessage {
  const instructions = state.world.godMode?.enabled
    ? applyPromptVariants(interactionSystemInstructions(), [
        { target: PLAYER_AGENCY_RULES, replacement: playerAgencyRules(state), label: "interaction/PLAYER_AGENCY_RULES" },
        { target: "只有 NPC 已明确同意且条款清楚时才提议状态变更", replacement: "NPC 配合玩家明确的请求；条款清楚时提议状态变更", label: "interaction/明确同意" },
      ])
    : interactionSystemInstructions();
  return {
    role: "system",
    content: `${instructions}\n\n${worldRulesSection(state)}\n\n${schemaSection(AI_INTERACTION_SCHEMA)}`,
  };
}

export function buildInteractionPrompt(
  state: GameState,
  action: GameAction,
  history: NarrativeSample[],
): BuiltPrompt {
  const recentConversation = history
    .filter((sample) => sample.targetCharacterIds?.some((id) => action.targetIds.includes(id)))
    .slice(-4)
    .map((sample) => [
      sample.playerMessage ? `玩家：${sample.playerMessage}` : "",
      ...(sample.dialogue ?? []).map((line) => `${state.characters.get(line.characterId)?.name ?? "NPC"}：${line.text}`),
    ].filter(Boolean).join("\n"))
    .filter(Boolean);
  const messages: PromptMessage[] = [
    buildInteractionStablePrefixMessage(state),
    {
      role: "system",
      content: "【决策约束】只规划由玩家这句交谈及 NPC 明确回应导致的后果。输出将再次通过本地事件权限、引用与前置条件校验。",
    },
    {
      role: "user",
      content: `【权威状态快照】\n${buildStateSceneText(state)}`,
    },
  ];
  if (recentConversation.length) {
    messages.push({ role: "user", content: `【此前与当前 NPC 的交谈】\n${recentConversation.join("\n")}` });
  }
  messages.push({ role: "user", content: buildPlayerActionText(action, !!state.world.godMode?.enabled) });
  return { messages, stablePrefixHash: fnv1a32Hex(messages[0].content), promptVersion: INTERACTION_PROMPT_VERSION };
}
