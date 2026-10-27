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
      importance: { type: "number", minimum: 0, maximum: 1 },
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
      delta: { type: "number", minimum: -20, maximum: 20, description: "变化幅度，建议小幅（±1~8）" },
      reason: { type: "string", maxLength: 200, description: "变化理由（进日志与记忆）" },
    },
    required: ["characterId", "delta"],
  },
};

/** 旁白通道：只写镜头叙述与提议，不写台词 */
export const AI_NARRATION_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    narration: { type: "string", minLength: 1, maxLength: 8000, description: "第三人称镜头叙述（不得包含人物台词）" },
    proposedEvents: PROPOSED_EVENTS_SCHEMA,
    suggestedChoices: SUGGESTED_CHOICES_SCHEMA,
    continuityNotes: CONTINUITY_NOTES_SCHEMA,
    unresolvedQuestions: { type: "array", items: { type: "string" } },
  },
  required: ["narration", "proposedEvents"],
  additionalProperties: true,
};

/** NPC agency proposes events without writing narration, so an empty narration is valid. */
export const AI_NPC_AGENCY_SCHEMA: JsonSchema = {
  ...AI_NARRATION_SCHEMA,
  properties: {
    ...AI_NARRATION_SCHEMA.properties,
    narration: { type: "string", maxLength: 8000, description: "NPC 自主行动不生成旁白；允许为空字符串" },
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
  additionalProperties: true,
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
    narration: { type: "string", minLength: 1, maxLength: 8000, description: "叙事文本" },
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
  additionalProperties: true,
};

/** 尝试从模型输出中提取 JSON（处理 ```json 包裹与前后杂质） */
export function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  // 去掉 markdown 代码围栏
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/.exec(trimmed);
  if (fenced) return fenced[1].trim();
  // 截取第一个 { 到最后一个 }
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start !== -1 && end > start) {
    return trimmed.slice(start, end + 1);
  }
  return trimmed;
}
