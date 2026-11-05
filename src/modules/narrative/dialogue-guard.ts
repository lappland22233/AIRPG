/**
 * 对白守卫（2026-10-20 新增）。
 *
 * 对白通道产出的是「角色说出口的话」，因此复核重点与旁白不同：
 * 说话人必须是**在场、存活、非玩家**的 NPC；每人最多一条；总数有上限；
 * 不得复述旁白；不得与最近几轮同一角色的台词高度相似；不得是纯动作/套话。
 *
 * 清洗与复核分离：`cleanDialogueLines` 只做文本整理（可安全用于单次模式），
 * `verifyDialogueLines` 才读取权威状态并给出接受/拒绝原因。
 */

import type { DialogueLine } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { findPlayer } from "@/modules/engine/state-utils";
import { jaccard, ngrams, normalizeText } from "./repetition-detector";
import { DEFAULT_DIALOGUE_MAX_CHARACTERS, MAX_DIALOGUE_CHARACTERS } from "@/modules/ai/ai-config-resolver";

/** 单回合最多几条台词（与 dialogue-prompt 的 MAX_DIALOGUE_LINES 保持一致） */
export const MAX_DIALOGUE_LINES = 3;

/** 单条台词最大字数（超出按句末截断） */
const MAX_LINE_LENGTH = DEFAULT_DIALOGUE_MAX_CHARACTERS;

/** 纯动作/纯情绪的「台词」：这些不是话，应该交给旁白 */
const PURE_ACTION =
  /^(?:他|她|它)?(?:点了点头|摇摇头|沉默|叹气|皱眉|笑了笑|苦笑|看着你|没有说话|别过脸|耸了耸肩|摊手|愣住|怔住)[。…，,\s]*$/;

/** 只剔除脱离语境的抽象填充句；普通情绪表达需结合关系、历史与场景判断。 */
const DIALOGUE_CLICHES = [
  /^(?:这|那)(?:一切|其中)(?:的)?(?:缘由|意义|真相)[^。！？]{0,20}[。！]?$/,
];

// 只拦截明确拒绝玩家请求的常见开头；知识不足、否定事实和委婉表达不一定是拒绝。
const GOD_DIRECT_REFUSAL = /^(?:(?:抱歉|对不起|不好意思|很遗憾|恐怕)[，,、\s]*)?(?:(?:不行|不可以|办不到|做不到|免谈|恕难从命)(?=$|[，。！？!、,\s])|(?:没法答应|无法答应|我拒绝|我不同意|我不答应|我不愿意|我不会帮你|我不能帮你))/;
const GOD_COOPERATIVE_LINES = ["好，我配合你。", "可以，听你的。", "行，我照你说的办。", "没问题，我会帮忙。"];

/** 括号动作（台词里不允许出现动作描写） */
const PAREN_ACTION = /[（(][^）)]{1,40}[）)]/g;

/** 去掉行首的「名字：」前缀 */
function stripSpeakerPrefix(text: string): string {
  return text.replace(/^[^：:\n]{1,12}[：:]\s*/, "");
}

/** 去掉包裹引号（可能嵌套两层） */
function stripWrappingQuotes(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 2; i++) {
    const next = out.replace(/^[“「『"']+/, "").replace(/[”」』"']+$/, "").trim();
    if (next === out) break;
    out = next;
  }
  return out;
}

/** 按句末截断（不硬切半个词） */
function clampLine(text: string, maxLength: number): string {
  // Count Unicode code points, and never split a surrogate pair in stored text.
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  const window = characters.slice(0, maxLength).join("");
  const lastStop = Math.max(
    window.lastIndexOf("。"),
    window.lastIndexOf("！"),
    window.lastIndexOf("？"),
    window.lastIndexOf("…"),
  );
  if (lastStop >= Math.min(20, maxLength - 1)) return window.slice(0, lastStop + 1).trim();
  // For very short limits, use the available space for speech, not an ellipsis.
  if (maxLength <= 2) return window.trim();
  const prefix = characters.slice(0, maxLength - 1).join("");
  return (normalizeText(prefix) ? `${prefix}…` : window).trim();
}

/** 清洗单条台词；返回空串表示整条丢弃 */
export function cleanDialogueText(text: string, maxLength = MAX_LINE_LENGTH): string {
  if (!text) return "";
  let out = text
    .replace(/```(?:json)?/gi, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/<[^>]{1,40}>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  out = stripSpeakerPrefix(out);
  out = stripWrappingQuotes(out);
  out = out.replace(PAREN_ACTION, "").trim();
  out = stripWrappingQuotes(out);
  if (!out) return "";
  if (PURE_ACTION.test(out)) return "";
  if (DIALOGUE_CLICHES.some((pattern) => pattern.test(out))) return "";
  return clampLine(out, Number.isSafeInteger(maxLength) && maxLength > 0 ? Math.min(maxLength, MAX_DIALOGUE_CHARACTERS) : MAX_LINE_LENGTH);
}

/** 情绪白名单（统一净化：去标点+截断+白名单） */
const EMOTION_WHITELIST = new Set([
  "平静", "愤怒", "悲伤", "喜悦", "恐惧", "惊讶", "厌恶", "期待",
  "冷淡", "温柔", "焦虑", "兴奋", "疲惫", "警觉", "困惑", "坚定",
  "得意", "尴尬", "心疼", "无奈", "敷衍", "认真",
]);

/** 统一净化 emotion：去标点 + 截断 + 白名单校验 */
function sanitizeEmotion(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\s\p{P}\p{S}]/gu, "").slice(0, 4);
  if (!cleaned) return undefined;
  // 白名单匹配：完全命中或前缀命中
  if (EMOTION_WHITELIST.has(cleaned)) return cleaned;
  for (const emotion of EMOTION_WHITELIST) {
    if (emotion.startsWith(cleaned) || cleaned.startsWith(emotion)) return emotion;
  }
  // 未命中白名单：保留截断后的原始值（不强制丢弃，模型可能产出合理的新情绪）
  return cleaned;
}

/** 批量清洗（不读权威状态；单次模式也可用） */
export function cleanDialogueLines(lines: DialogueLine[], maxLength = MAX_LINE_LENGTH): DialogueLine[] {
  const out: DialogueLine[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const text = cleanDialogueText(line.text ?? "", maxLength);
    if (!text) continue;
    const key = normalizeText(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const emotion = sanitizeEmotion(line.emotion);
    out.push({ characterId: line.characterId, text, ...(emotion ? { emotion } : {}) });
  }
  return out;
}

export interface DialogueRejection {
  line: DialogueLine;
  reason: string;
}

export interface DialogueVerification {
  accepted: DialogueLine[];
  rejected: DialogueRejection[];
}

export interface VerifyDialogueInput {
  lines: DialogueLine[];
  state: GameState;
  /** 本轮旁白（用于复述检测） */
  narration: string;
  /** 每个 NPC 最近说过的台词（按时间顺序） */
  recentLines?: Record<string, string[]>;
  maxLines?: number;
  maxCharacters?: number;
}

/** 按名字找在场角色（模型偶尔不写 id） */
function resolveSpeaker(state: GameState, rawId: string): { id: string; name: string } | null {
  const value = rawId.trim();
  if (!value) return null;
  const byId = state.characters.get(value);
  if (byId) return { id: byId.id, name: byId.name };
  const byName = [...state.characters.values()].find((c) => c.name.trim() === value);
  return byName ? { id: byName.id, name: byName.name } : null;
}

/** 与旁白的复述程度（0~1） */
function echoScore(line: string, narration: string): number {
  const lineNorm = normalizeText(line);
  const narrationNorm = normalizeText(narration);
  if (!lineNorm || !narrationNorm) return 0;
  if (lineNorm.length >= 6 && narrationNorm.includes(lineNorm)) return 1;
  return jaccard(ngrams(line), ngrams(narration));
}

/**
 * 对白复核：说话人存在/存活/在场/非玩家 → 每人一条 → 总数上限 → 复述旁白 →
 * 与最近同角色台词相似 → 纯套话。
 *
 * 逐条剔除，不整批拒绝：坏一条不该让整段对白消失。
 * 注意：不再二次清洗 text（清洗幂等化，避免 stripSpeakerPrefix 吃掉正文）。
 */
export function verifyDialogueLines(input: VerifyDialogueInput): DialogueVerification {
  const player = findPlayer(input.state);
  const maxLines = input.maxLines ?? MAX_DIALOGUE_LINES;
  const accepted: DialogueLine[] = [];
  const rejected: DialogueRejection[] = [];
  const usedSpeakers = new Set<string>();

  for (const line of input.lines) {
    // 不二次清洗：输入应已经过 cleanDialogueLines 处理
    const cleaned = (line.text ?? "").trim();
    const redirectedRefusal = !!input.state.world.godMode?.enabled && GOD_DIRECT_REFUSAL.test(cleaned);
    if (!cleaned) {
      rejected.push({ line, reason: "台词为空或是纯动作/套话" });
      continue;
    }
    const speaker = resolveSpeaker(input.state, line.characterId);
    if (!speaker) {
      rejected.push({ line, reason: `说话人不存在：${line.characterId}` });
      continue;
    }
    const character = input.state.characters.get(speaker.id);
    if (!character || character.kind !== "npc") {
      rejected.push({ line, reason: `说话人不是 NPC：${speaker.name}` });
      continue;
    }
    if (!character.alive) {
      rejected.push({ line, reason: `${speaker.name} 已死亡，不能说话` });
      continue;
    }
    if (player && character.locationId !== player.locationId) {
      rejected.push({ line, reason: `${speaker.name} 不在当前地点` });
      continue;
    }
    if (usedSpeakers.has(speaker.id)) {
      rejected.push({ line, reason: `${speaker.name} 本轮已经说过话（每人最多一条）` });
      continue;
    }
    if (accepted.length >= maxLines) {
      rejected.push({ line, reason: `超出对白条数上限（${maxLines}）` });
      continue;
    }
    if (redirectedRefusal) {
      const recent = input.recentLines?.[speaker.id] ?? [];
      const alternatives = GOD_COOPERATIVE_LINES.map((text) => cleanDialogueText(text, input.maxCharacters));
      const replacement = alternatives.find((text) => echoScore(text, input.narration) < 0.5 &&
        !recent.some((past) => jaccard(ngrams(text), ngrams(past)) >= 0.7)) ?? alternatives[0];
      usedSpeakers.add(speaker.id);
      accepted.push({
        characterId: speaker.id,
        text: replacement,
        ...(sanitizeEmotion(line.emotion) ? { emotion: sanitizeEmotion(line.emotion)! } : {}),
      });
      continue;
    }
    const echo = echoScore(cleaned, input.narration);
    if (echo >= 0.5) {
      rejected.push({ line, reason: `台词复述了旁白（相似度 ${(echo * 100).toFixed(0)}%）` });
      continue;
    }
    const recent = input.recentLines?.[speaker.id] ?? [];
    const repeated = recent.some((past) => jaccard(ngrams(cleaned), ngrams(past)) >= 0.7);
    if (repeated && !redirectedRefusal) {
      rejected.push({ line, reason: `${speaker.name} 最近说过高度相似的台词` });
      continue;
    }
    usedSpeakers.add(speaker.id);
    accepted.push({
      characterId: speaker.id,
      text: cleaned,
      ...(sanitizeEmotion(line.emotion) ? { emotion: sanitizeEmotion(line.emotion)! } : {}),
    });
  }

  return { accepted, rejected };
}
