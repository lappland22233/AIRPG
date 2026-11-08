/**
 * AI 结构化输出 Schema。
 *
 * 2026-10-20 拆分：
 * - `AI_NARRATION_SCHEMA`：旁白通道（叙述 + 事件提议 + 推荐行动 + 连续性声明），**不含台词**；
 * - `AI_DIALOGUE_SCHEMA`：对白通道（在场 NPC 台词 + 好感度建议），**不含事件**；
 * - `AI_STORY_RESPONSE_SCHEMA`：单次模式（`narrativeMode = "combined"`）的兼容 Schema。
 *
 * AI 不得只返回自然语言；所有事件提议必须匹配 Schema 才进入本地复核。
 */

import type { JsonSchema } from "@/types";
import { MAX_RELATION_DELTA } from "@/modules/engine/favorability";

/**
 * 旁白正文长度上限（字符）。Schema `maxLength` 与 output-validator 的截断判定
 * 共用同一常量，避免 7900/8000 两处口径不一致。达到上限即视为可能被 Token 截断。
 */
export const NARRATION_MAX_LENGTH = 8000;

/** 事件重要性等级（与引擎 `Importance`、记忆系统 importanceLevel 一致）。 */
export const IMPORTANCE_LEVELS = ["S", "A", "B", "C"] as const;

/** 事件提议：三个通道共用 */
export const PROPOSED_EVENTS_SCHEMA: JsonSchema = {
  type: "array",
  description: "状态变更提议（不等于已发生，须经规则引擎结算）",
  items: {
    type: "object",
    properties: {
      type: { type: "string", description: "事件类型（须已登记）" },
      actorId: { type: "string" },
      targetIds: { type: "array", items: { type: "string" } },
      payload: {
        type: "object",
        description: "事件载荷（须符合事件类型 Schema）",
      },
      reason: { type: "string", minLength: 1 },
      importance: {
        type: "string",
        enum: [...IMPORTANCE_LEVELS],
        description: "重要性等级：S=关键/不可逆，A=重要，B=一般，C=次要（也可写 0-1 数值，内部按阈值映射为等级）",
      },
    },
    required: ["type", "payload", "reason"],
  },
};

/** 推荐行动：只作为 UI 建议，不产生事件 */
export const SUGGESTED_CHOICES_SCHEMA: JsonSchema = {
  type: "array",
  items: {
    type: "object",
    properties: {
      id: { type: "string" },
      text: { type: "string" },
      action: {
        type: "object",
        properties: {
          type: { type: "string" },
          actorId: { type: "string" },
          targetIds: { type: "array", items: { type: "string" } },
          parameters: { type: "object" },
        },
        required: ["type", "actorId"],
      },
    },
    required: ["id", "text", "action"],
  },
};

/** 连续性声明（供冲突检查） */
const CONTINUITY_NOTES_SCHEMA: JsonSchema = {
  type: "array",
  description: "连续性声明（供冲突检查）",
  items: {
    type: "object",
    properties: {
      subjectIds: { type: "array", items: { type: "string" } },
      claim: { type: "string" },
      sourceEventIds: { type: "array", items: { type: "string" } },
    },
    required: ["subjectIds", "claim"],
  },
};

/** 好感度变化建议（对白通道专用：根据本轮台词判断 NPC 态度） */
const FAVOR_DELTA_SCHEMA: JsonSchema = {
  type: "array",
  description: "好感度变化建议（根据本轮对话判断；不是事件提议，由引擎转译成 FAVORABILITY_CHANGED）",
  items: {
    type: "object",
    properties: {
      characterId: { type: "string", description: "NPC 角色 ID（必须引用已存在角色）" },
      delta: { type: "number", minimum: -MAX_RELATION_DELTA, maximum: MAX_RELATION_DELTA, description: `变化幅度，建议小幅（±1~8），上限 ±${MAX_RELATION_DELTA}` },
      reason: { type: "string", maxLength: 200, description: "变化理由（进日志与记忆）" },
    },
    required: ["characterId", "delta"],
  },
};

/** 旁白通道：只写镜头叙述与提议，不写台词 */
export const AI_NARRATION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    narration: { type: "string", minLength: 1, maxLength: NARRATION_MAX_LENGTH, description: "第三人称镜头叙述（不得包含人物台词）" },
    proposedEvents: PROPOSED_EVENTS_SCHEMA,
    suggestedChoices: SUGGESTED_CHOICES_SCHEMA,
    continuityNotes: CONTINUITY_NOTES_SCHEMA,
    unresolvedQuestions: { type: "array", items: { type: "string" } },
  },
  required: ["narration", "proposedEvents"],
  additionalProperties: false,
};

/** NPC agency proposes events without writing narration, so an empty narration is valid. */
export const AI_NPC_AGENCY_SCHEMA: JsonSchema = {
  ...AI_NARRATION_SCHEMA,
  properties: {
    ...AI_NARRATION_SCHEMA.properties,
    narration: { type: "string", maxLength: NARRATION_MAX_LENGTH, description: "NPC 自主行动不生成旁白；允许为空字符串" },
  },
};

/** 对白通道：只写在场角色的台词与好感度建议 */
export const AI_DIALOGUE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      description: "在场 NPC 的台词（每人最多一条；没人开口时为空数组）",
      items: {
        type: "object",
        properties: {
          characterId: { type: "string", description: "说话角色的 id（必须来自声音卡）" },
          text: { type: "string", minLength: 1, maxLength: 2000, description: "台词正文（不含引号、动作或「他说：」）" },
          emotion: { type: "string", maxLength: 12, description: "情绪标签（如 冷淡/催促/试探）" },
        },
        required: ["characterId", "text"],
      },
    },
    favorDelta: FAVOR_DELTA_SCHEMA,
    suggestedChoices: SUGGESTED_CHOICES_SCHEMA,
  },
  required: ["lines"],
  additionalProperties: false,
};

/** Dialog interaction agent: structured world events and player-confirmable actions only. */
export const AI_INTERACTION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    proposedEvents: PROPOSED_EVENTS_SCHEMA,
    suggestedChoices: SUGGESTED_CHOICES_SCHEMA,
  },
  required: ["proposedEvents"],
  additionalProperties: false,
};

/** 单次模式（兼容）：一次产出旁白 + 台词 + 提议 */
export const AI_STORY_RESPONSE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    narration: { type: "string", minLength: 1, maxLength: NARRATION_MAX_LENGTH, description: "叙事文本" },
    dialogue: {
      type: "array",
      description: "NPC 对话（characterId 必须引用已存在角色）",
      items: {
        type: "object",
        properties: {
          characterId: { type: "string" },
          text: { type: "string", minLength: 1 },
          emotion: { type: "string" },
        },
        required: ["characterId", "text"],
      },
    },
    proposedEvents: PROPOSED_EVENTS_SCHEMA,
    suggestedChoices: SUGGESTED_CHOICES_SCHEMA,
    continuityNotes: CONTINUITY_NOTES_SCHEMA,
    unresolvedQuestions: { type: "array", items: { type: "string" } },
    favorDelta: FAVOR_DELTA_SCHEMA,
  },
  required: ["narration", "proposedEvents"],
  additionalProperties: false,
};

/** 剥离推理模型常见的 <think>...</think> 标签，避免污染 JSON 提取与 Agent 上下文 */
export function stripThinkingTags(text: string): string {
  return text.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, "").trim();
}

/** 尝试从模型输出中提取 JSON（处理 ```json 包裹、前后杂质与截断代码围栏） */
export function extractJsonPayload(raw: string): string {
  const cleaned = stripThinkingTags(raw);
  const trimmed = cleaned.trim();
  // 1. 去掉完整的 markdown 代码围栏
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  if (fenced) return fenced[1].trim();

  // 2. 截断场景：只有开头围栏但结尾被截断（例如 ```json\n{...）
  const leadingFence = /^```(?:json)?\s*\n?/i.exec(trimmed);
  const withoutLeading = leadingFence ? trimmed.slice(leadingFence[0].length).trim() : trimmed;

  // 3. 截取第一个 { 到最后一个 }
  const start = withoutLeading.indexOf("{");
  const end = withoutLeading.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return withoutLeading.slice(start, end + 1);
  }

  // 4. 截断容错：如果包含 { 但被截断导致没有末尾 }，截取从 { 开始的全部剩余内容，以便后续修复器修补
  if (start !== -1) {
    return withoutLeading.slice(start);
  }

  return withoutLeading;
}

/** 去掉对象/数组结尾多余的逗号（`{"a":1,}` → `{"a":1}`），模型最常见的坏格式之一。 */
export function stripTrailingCommas(text: string): string {
  return text.replace(/,\s*([}\]])/g, "$1");
}

/**
 * 截断补全：模型输出被 Token 上限截断时，JSON 常常缺少收尾的引号/括号。
 * 逐字符扫描（跳过字符串内部），统计未闭合的 `{`/`[`，必要时补一个 `null`
 * 占位再按栈顺序补齐闭合符，尽力把被截断的对象还原成可解析的 JSON。
 */
export function repairTruncatedJson(text: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === "{" || ch === "[") { stack.push(ch); continue; }
    if (ch === "}" || ch === "]") stack.pop();
  }
  let repaired = text;
  if (inString) repaired += '"';
  // 悬空的 `:`（值被截断）先补一个 null，避免生成 `{"a":}` 这类非法结构；
  // 悬空的 `,` 直接删除（尾逗号）。
  const trimmedEnd = repaired.replace(/\s+$/, "");
  if (trimmedEnd.endsWith(":")) repaired += "null";
  else if (trimmedEnd.endsWith(",")) repaired = repaired.replace(/,\s*$/, "");
  for (let i = stack.length - 1; i >= 0; i--) repaired += stack[i] === "{" ? "}" : "]";
  return repaired;
}

/**
 * 宽容解析模型 JSON：去围栏/截取 → 直接解析 → 修尾逗号 → 截断补全。
 * 与 trade-service 的既有宽容实现共享；全部失败时抛错（消息以 `invalid json` 开头）。
 */
export function parseJsonPayload(raw: string): unknown {
  const extracted = extractJsonPayload(raw);
  const stripped = stripTrailingCommas(extracted);
  const candidates = [extracted, stripped, repairTruncatedJson(stripped)];
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      /* 继续尝试下一种修复 */
    }
  }
  // 退一步：直接从原文首个 { 到末个 } 截取后再修尾逗号（extractJsonPayload 之外的兜底）。
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = stripTrailingCommas(raw.slice(start, end + 1));
    for (const candidate of [sliced, repairTruncatedJson(sliced)]) {
      try {
        return JSON.parse(candidate);
      } catch {
        /* 失败 */
      }
    }
  }
  throw new Error("invalid json");
}

/**
 * JSON 结构完整性判定：去围栏/修尾逗号后仍无法直接解析、但截断补全后能解析
 * → 说明原文被 Token 上限截断（缺少收尾括号）。仅尾逗号等格式瑕疵不算截断。
 */
export function detectTruncatedPayload(raw: string): boolean {
  const extracted = stripTrailingCommas(extractJsonPayload(raw));
  try {
    JSON.parse(extracted);
    return false;
  } catch {
    /* 需要截断补全才能解析→疑似截断 */
  }
  try {
    JSON.parse(repairTruncatedJson(extracted));
    return true;
  } catch {
    return false;
  }
}
