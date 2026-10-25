/**
 * 对白通道提示词（dialogue-v1）。
 *
 * 角色设定：**在场 NPC 的扮演者**。只写「此刻说出口的话」，
 * 不解释设定、不复述旁白、不写动作神态、不替玩家说话。
 *
 * 为了压住「所有 NPC 一个腔调」，每个在场角色带一张**声音卡**：
 * 名字 / 身份 / 个性 / 对玩家好感档位 / 已知事实 / 最近说过的三句台词。
 * 稳定前缀只含世界简报与对白 Schema；旁白与声音卡属于动态上下文。
 */

import type { CharacterState } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { AI_DIALOGUE_SCHEMA } from "../output-schema";
import { favorabilityOf, favorabilityTier } from "@/modules/relations/favorability";
import { findPlayer } from "@/modules/engine/state-utils";
import { PLAYER_AGENCY_RULES } from "../story-direction";
import { fnv1a32Hex } from "@/utils/hash";
import {
  characterIdHint,
  DIALOGUE_DISCIPLINE,
  schemaSection,
  worldBriefSection,
  type BuiltPrompt,
  type PromptMessage,
} from "./shared";

export const DIALOGUE_PROMPT_VERSION = "dialogue-v2";

/** 单回合最多几条台词（超过后由本地守卫截断） */
export const MAX_DIALOGUE_LINES = 3;

export interface DialoguePromptInput {
  /** 本轮旁白（只读事实；对白不得复述它） */
  narration: string;
  /** 每个 NPC 最近说过的台词（按时间顺序，最多 3 条） */
  recentLines?: Record<string, string[]>;
  /** 本轮玩家行动的自然语言描述（可选） */
  actionLabel?: string;
  maxLines?: number;
}

/** 当前场景内可开口的角色（存活、NPC、与玩家同地点） */
export function presentNpcCharacters(state: GameState): CharacterState[] {
  const player = findPlayer(state);
  if (!player) return [];
  return [...state.characters.values()]
    .filter((c) => c.kind === "npc" && c.alive && c.locationId === player.locationId)
    .slice(0, 4);
}

/** 对白通道稳定系统提示词 */
export function dialogueSystemInstructions(): string {
  return [
    "你是在场 NPC 的扮演者，负责单人文字冒险里的角色对白。",
    "你只写角色此刻说出口的话；旁白由另一个通道负责，你不得复述或改写它。",
    "",
    PLAYER_AGENCY_RULES,
    "",
    DIALOGUE_DISCIPLINE,
    "",
    "【输出要求】",
    "只输出一个 JSON 对象（不要 markdown 代码围栏之外的任何文字），结构见输出约束。",
    "lines 里每条只放 characterId、text、emotion；text 是纯台词，不带引号、不带动作描写。",
  ].join("\n");
}

/** 稳定前缀：系统提示词 + 紧凑世界简报 + 对白 Schema */
export function buildDialogueStablePrefixMessage(state: GameState): PromptMessage {
  return {
    role: "system",
    content: `${dialogueSystemInstructions()}\n\n${worldBriefSection(state)}\n\n${schemaSection(AI_DIALOGUE_SCHEMA, { events: false })}`,
  };
}

/** 声音卡：每个在场角色一段，限制长度避免撑爆上下文 */
export function buildVoiceCards(state: GameState, recentLines: Record<string, string[]> = {}): string {
  const player = findPlayer(state);
  const npcs = presentNpcCharacters(state);
  if (npcs.length === 0) return "【在场角色】无（本轮 lines 返回空数组）";
  const lines = ["【在场角色·声音卡】"];
  for (const npc of npcs) {
    const favor = player ? favorabilityOf(state, npc.id, player.id) : 0;
    const tier = favorabilityTier(favor);
    const inParty = state.party.includes(npc.id);
    lines.push(
      `- ${npc.name}（id=${npc.id}）｜${npc.description || "无描述"}` +
        `${(npc.personality || state.world.npcs?.find(n => n.id === npc.id)?.personality) ? `｜个性：${(npc.personality || state.world.npcs?.find(n => n.id === npc.id)?.personality || "").slice(0, 120)}` : ""}` +
        `｜对玩家：${tier.label}（好感 ${favor}）${inParty ? "｜在队伍中" : ""}`,
    );
    const known = (npc.knowledge ?? []).slice(-3).map((k) => k.factId);
    if (known.length > 0) lines.push(`  知道的事：${known.join("、")}`);
    const recent = (recentLines[npc.id] ?? []).filter((t) => t.trim().length > 0).slice(-3);
    if (recent.length > 0) lines.push(`  最近说过（不要重复）：${recent.join(" ／ ")}`);
  }
  return lines.join("\n");
}

/** 动态上下文：本轮旁白 + 声音卡 + 可选行动说明 */
export function buildDialogueStateText(state: GameState, input: DialoguePromptInput): string {
  const parts: string[] = [
    "【本轮已经发生（旁白，只读）】",
    input.narration.trim() || "（本轮没有旁白）",
  ];
  if (input.actionLabel) parts.push(`【玩家本轮行动】${input.actionLabel}`);
  parts.push(buildVoiceCards(state, input.recentLines ?? {}));
  return parts.join("\n");
}

/** 输出约束 */
export function buildDialogueConstraintText(state: GameState, maxLines = MAX_DIALOGUE_LINES): string {
  return [
    "【本轮约束】",
    `- lines 最多 ${maxLines} 条；每个角色最多 1 条；没人愿意开口时返回 {"lines":[]}。`,
    "- 只能使用声音卡里的 characterId；不得新增角色，不得让玩家说话。",
    "- text ≤ 80 字；按需要说一两句，先答问题再表达态度，不凑满字数。不复述旁白，不写动作与心理。",
    "- emotion 用一个 1~4 字的标签（冷淡/催促/试探/敷衍/警惕…），可选。",
    "- favorDelta 只在本轮言行明显改变态度时给，幅度 ±1~5；没有变化就省略。",
    `- 可用角色：${characterIdHint(state)}`,
  ].join("\n");
}

/** 组装三段式对白提示词 */
export function buildDialoguePrompt(state: GameState, input: DialoguePromptInput): BuiltPrompt {
  const maxLines = input.maxLines ?? MAX_DIALOGUE_LINES;
  const messages: PromptMessage[] = [
    buildDialogueStablePrefixMessage(state),
    { role: "user", content: buildDialogueStateText(state, input) },
    { role: "user", content: buildDialogueConstraintText(state, maxLines) },
  ];
  return {
    messages,
    stablePrefixHash: fnv1a32Hex(messages[0].content),
    promptVersion: DIALOGUE_PROMPT_VERSION,
  };
}
