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
import { DEFAULT_DIALOGUE_MAX_CHARACTERS, DEFAULT_DIALOGUE_MAX_SPEAKERS } from "../ai-config-resolver";
import { favorabilityOf, favorabilityTier } from "@/modules/relations/favorability";
import { findPlayer } from "@/modules/engine/state-utils";
import { PLAYER_AGENCY_RULES, playerAgencyRules } from "../story-direction";
import { fnv1a32Hex } from "@/utils/hash";
import {
  applyPromptVariants,
  characterIdHint,
  DIALOGUE_DISCIPLINE,
  GOD_DIALOGUE_COOPERATE_VARIANT,
  builtInActionToolsSection,
  locationRelationsSection,
  schemaSection,
  worldBriefSection,
  type BuiltPrompt,
  type PromptMessage,
} from "./shared";

export const DIALOGUE_PROMPT_VERSION = "dialogue-v6";

/** 单回合最多几条台词（超过后由本地守卫截断） */
export const MAX_DIALOGUE_LINES = DEFAULT_DIALOGUE_MAX_SPEAKERS;

export interface DialoguePromptInput {
  /** 本轮旁白（只读事实；对白不得复述它） */
  narration: string;
  /** 每个 NPC 最近说过的台词（按时间顺序，最多 3 条） */
  recentLines?: Record<string, string[]>;
  /** 本轮玩家行动的自然语言描述（可选） */
  actionLabel?: string;
  maxLines?: number;
  maxCharacters?: number;
  /** 仅保留和本轮交谈对象有关的最近回合，供连续多轮对白使用。 */
  conversationHistory?: Array<{ playerMessage?: string; dialogue: Array<{ characterId: string; text: string }> }>;
}

/** 声音卡/在场角色列出上限（超出补省略标记，控制上下文预算） */
const MAX_VOICE_CARD_NPCS = 4;
/** 声音卡里个性提示词的截断长度（超出补省略号） */
const VOICE_CARD_PERSONALITY_LIMIT = 120;

/** 当前场景内全部可开口角色（存活、NPC、与玩家同地点；不截断） */
function allPresentNpcCharacters(state: GameState): CharacterState[] {
  const player = findPlayer(state);
  if (!player) return [];
  return [...state.characters.values()]
    .filter((c) => c.kind === "npc" && c.alive && c.locationId === player.locationId);
}

/** 当前场景内可开口的角色（存活、NPC、与玩家同地点；最多 MAX_VOICE_CARD_NPCS 个） */
export function presentNpcCharacters(state: GameState): CharacterState[] {
  return allPresentNpcCharacters(state).slice(0, MAX_VOICE_CARD_NPCS);
}

/** 对白通道稳定系统提示词 */
export function dialogueSystemInstructions(): string {
  return [
    "你是在场 NPC 的扮演者，负责单人文字冒险里的角色对白。",
    "你只写角色此刻说出口的话；旁白由另一个通道负责，你不得复述或改写它。",
    "回应玩家刚刚说的话，接着已有对话往下谈。日常说话用自然短句，直接、具体，允许迟疑、反问、拒绝或暂时不答；不要每轮都总结、致谢、寒暄或用相同句式收尾。",
    "不要替玩家答应、接受交易、招募、移动、攻击或作出其他决定。把可执行的后续行动放进 suggestedChoices，等玩家亲自点击。",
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
  const instructions = state.world.godMode?.enabled
    ? applyPromptVariants(dialogueSystemInstructions(), [
        { target: PLAYER_AGENCY_RULES, replacement: playerAgencyRules(state), label: "dialogue/PLAYER_AGENCY_RULES" },
        GOD_DIALOGUE_COOPERATE_VARIANT,
        { target: "允许迟疑、反问、拒绝或暂时不答", replacement: "直接回应并配合玩家请求", label: "dialogue/迟疑反问" },
      ])
    : dialogueSystemInstructions();
  return {
    role: "system",
    content: `${instructions}\n\n${worldBriefSection(state)}\n\n${locationRelationsSection(state)}\n\n${builtInActionToolsSection()}\n\n${schemaSection(AI_DIALOGUE_SCHEMA, { events: false })}`,
  };
}

/** 声音卡：每个在场角色一段，限制长度避免撑爆上下文 */
export function buildVoiceCards(state: GameState): string {
  const player = findPlayer(state);
  const allPresent = allPresentNpcCharacters(state);
  const npcs = allPresent.slice(0, MAX_VOICE_CARD_NPCS);
  if (npcs.length === 0) return "【在场角色】无（本轮 lines 返回空数组）";
  const lines = ["【在场角色·声音卡】"];
  for (const npc of npcs) {
    const favor = player ? favorabilityOf(state, npc.id, player.id) : 0;
    const tier = favorabilityTier(favor);
    const inParty = state.party.includes(npc.id);
    const personality = npc.personality || state.world.npcs?.find(n => n.id === npc.id)?.personality || "";
    const clipped = personality.length > VOICE_CARD_PERSONALITY_LIMIT ? "…" : "";
    lines.push(
      `- ${npc.name}（id=${npc.id}）｜${npc.description || "无描述"}` +
        `${personality ? `｜个性：${personality.slice(0, VOICE_CARD_PERSONALITY_LIMIT)}${clipped}` : ""}` +
        `｜对玩家：${tier.label}（好感 ${favor}）${inParty ? "｜在队伍中" : ""}`,
    );
    const known = (npc.knowledge ?? []).slice(-3).map((k) => k.factId);
    if (known.length > 0) lines.push(`  知道的事：${known.join("、")}`);
    const hints = npc.dialogueHints ?? (state.world.npcs?.find((n) => n.id === npc.id) as unknown as { dialogueHints?: string[] })?.dialogueHints ?? [];
    if (hints.length > 0) lines.push(`  说话风格与提示：${hints.join("、")}`);
  }
  if (allPresent.length > npcs.length) {
    lines.push(`（另有 ${allPresent.length - npcs.length} 个在场角色未列出，本轮不可让其开口）`);
  }
  return lines.join("\n");
}

function buildRecentNpcLines(state: GameState, recentLines: Record<string, string[]> = {}): string {
  const lines = [...state.characters.values()]
    .filter((character) => character.kind === "npc" && character.alive && character.locationId === findPlayer(state)?.locationId)
    .slice(0, 4)
    .map((npc) => {
      const recent = (recentLines[npc.id] ?? []).filter((text) => text.trim().length > 0).slice(-3);
      return recent.length ? `- ${npc.name}：${recent.join(" ／ ")}` : "";
    })
    .filter(Boolean);
  return lines.length ? `【最近台词·避免重复】\n${lines.join("\n")}` : "";
}

/** 动态上下文：本轮旁白 + 声音卡 + 可选行动说明 */
export function buildDialogueStateText(state: GameState, input: DialoguePromptInput): string {
  const parts: string[] = [buildVoiceCards(state)];
  if (input.narration.trim()) {
    parts.push("【本轮已经发生（旁白，只读）】", input.narration.trim());
  } else {
    parts.push("【本轮上下文】对白通道与旁白通道正在并行处理；只能依据已提交状态、玩家原话和下面的历史，不要预设尚未确认的结果。");
  }
  const history = input.conversationHistory ?? [];
  if (history.length > 0) {
    parts.push("【当前对话对象的最近交谈·只读】");
    for (const turn of history.slice(-4)) {
      if (turn.playerMessage) parts.push(`玩家：${turn.playerMessage}`);
      for (const line of turn.dialogue) {
        const name = state.characters.get(line.characterId)?.name ?? "NPC";
        parts.push(`${name}：${line.text}`);
      }
    }
  }
  const recentNpcLines = buildRecentNpcLines(state, input.recentLines ?? {});
  if (recentNpcLines) parts.push(recentNpcLines);
  if (input.actionLabel) parts.push(`【玩家本轮行动】${input.actionLabel}`);
  return parts.join("\n");
}

/** 输出约束 */
export function buildDialogueConstraintText(state: GameState, maxLines = MAX_DIALOGUE_LINES, maxCharacters = DEFAULT_DIALOGUE_MAX_CHARACTERS): string {
  return [
    "【本轮约束】",
    `- lines 最多 ${maxLines} 条；每个角色最多 1 条；没人愿意开口时返回 {"lines":[]}。`,
    "- 只能使用声音卡里的 characterId；不得新增角色，不得让玩家说话。",
    `- text ≤ ${maxCharacters} 字；按需要说清楚，先答问题再表达态度，不凑满字数。不复述旁白，不写动作与心理。`,
    "- emotion 用一个 1~4 字的标签（冷淡/催促/试探/敷衍/警惕…），可选。",
    "- favorDelta 只在本轮言行明显改变态度时给，幅度 ±1~5；没有变化就省略。",
    "- suggestedChoices 最多 4 个，只建议紧接本轮对话的实际行动；行动必须与玩家意图和当前状态相符。没有合适选择时返回空数组或省略。",
    `- 可用角色：${characterIdHint(state)}`,
  ].join("\n");
}

/** 组装分层对白提示词：稳定约束靠前，角色历史与本轮行动靠后。 */
export function buildDialoguePrompt(state: GameState, input: DialoguePromptInput): BuiltPrompt {
  const maxLines = input.maxLines ?? MAX_DIALOGUE_LINES;
  const messages: PromptMessage[] = [
    buildDialogueStablePrefixMessage(state),
    { role: "system", content: buildDialogueConstraintText(state, maxLines, input.maxCharacters) },
    { role: "user", content: buildDialogueStateText(state, input) },
  ];
  return {
    messages,
    stablePrefixHash: fnv1a32Hex(messages[0].content),
    promptVersion: DIALOGUE_PROMPT_VERSION,
  };
}
