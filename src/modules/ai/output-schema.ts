/**
 * AI 结构化输出 Schema：AIStoryResponse 的严格定义。
 * AI 不得只返回自然语言；所有事件提议必须匹配此结构才进入审核。
 */

import type { JsonSchema } from "@/types";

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
    proposedEvents: {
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
    },
    suggestedChoices: {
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
    },
    continuityNotes: {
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
    },
    unresolvedQuestions: { type: "array", items: { type: "string" } },
    favorDelta: {
      type: "array",
      description: "好感度变化建议（根据本轮对话判断；不是事件提议，由引擎转译成 FAVORABILITY_CHANGED）",
      items: {
        type: "object",
        properties: {
          characterId: { type: "string", description: "NPC 角色 ID（必须引用已存在角色）" },
          delta: { type: "number", minimum: -10, maximum: 10, description: "变化幅度，建议小幅（±1~5）" },
          reason: { type: "string", maxLength: 200, description: "变化理由（进日志与记忆）" },
        },
        required: ["characterId", "delta"],
      },
    },
  },
  required: ["narration", "proposedEvents"],
  additionalProperties: false,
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
