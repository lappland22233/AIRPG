/**
 * 摘要器：把旧事件压缩为 SummaryRecord（第四层）。
 * 铁律：摘要只是检索辅助，不是事实来源——keyFacts 必须可追溯到源事件，
 * 且 S 级事件永不压缩删除（sLevelNeverDrop）。
 */

import type { EventId, GameEvent, SummaryRecord, TurnId } from "@/types";

export interface SummaryInput {
  worldId: string;
  timelineId: string;
  events: GameEvent[];
  createdAt: number;
}

/** 内容条目数上限 */
const MAX_CONTENT_ENTRIES = 30;
/** 内容总字数上限 */
const MAX_CONTENT_CHARS = 1200;

/** 生成摘要（抽取式：按事件类型聚合叙述关键事实）；空事件返回 null（不落库） */
export function summarizeEvents(input: SummaryInput): SummaryRecord | null {
  const { events, worldId, timelineId, createdAt } = input;
  if (events.length === 0) return null;

  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const fromSeq = sorted[0].seq;
  const toSeq = sorted[sorted.length - 1].seq;

  // 聚合：按事件类型计数 + S/A 级事件逐条列出
  const counts = new Map<string, number>();
  const keyEvents = sorted.filter((e) => e.importance === "S" || e.importance === "A");
  for (const event of sorted) {
    counts.set(event.type, (counts.get(event.type) ?? 0) + 1);
  }

  const parts: string[] = [];
  parts.push(`第 ${fromSeq}-${toSeq} 号事件共 ${sorted.length} 起。`);
  let entryCount = 1;
  for (const [type, count] of counts) {
    if (entryCount >= MAX_CONTENT_ENTRIES) {
      parts.push(`…另有 ${counts.size - entryCount + 1} 种事件类型未列出`);
      break;
    }
    parts.push(`${type}×${count}`);
    entryCount++;
  }
  if (keyEvents.length > 0) {
    parts.push("关键事件：");
    entryCount++;
    for (const event of keyEvents) {
      if (entryCount >= MAX_CONTENT_ENTRIES) {
        parts.push(`…另有 ${keyEvents.length - (entryCount - 1)} 条关键事件未列出`);
        break;
      }
      parts.push(`- [${event.type}] ${describePayload(event)}`);
      entryCount++;
    }
  }

  let content = parts.join("\n");
  // 总字数上限
  if (content.length > MAX_CONTENT_CHARS) {
    content = content.slice(0, MAX_CONTENT_CHARS) + "\n…（内容超出上限已截断）";
  }

  return {
    // Sequence numbers are scoped to a timeline. Encode the tuple so equal
    // ranges on different branches cannot overwrite each other in IndexedDB.
    id: `sum_v2_${encodeURIComponent(JSON.stringify([worldId, timelineId, fromSeq, toSeq]))}`,
    worldId,
    timelineId,
    fromSeq,
    toSeq,
    turnRange: [sorted[0].turnId as TurnId, sorted[sorted.length - 1].turnId as TurnId],
    content,
    keyFacts: keyEvents.slice(0, MAX_CONTENT_ENTRIES).map((e) => `${e.type}:${describePayload(e)}`),
    createdAt,
    sourceEventIds: keyEvents.map((e) => e.id as EventId),
  };
}

/** payload 描述：数组取前 N 项、对象白名单展开、标量直接输出 */
function describePayload(event: GameEvent): string {
  const p = event.payload;
  const parts: string[] = [];
  const WHITELIST_KEYS = new Set([
    "characterId", "itemId", "questId", "locationId", "toLocationId", "fromLocationId",
    "targetId", "subjectId", "npcId", "factId", "amount", "delta", "cause", "reason",
    "topic", "description", "intent", "to", "from", "toLevel", "stageId", "factionId",
    "dimension", "valueAfter", "currencyId", "source", "promiseId", "knowledgeKind",
  ]);
  for (const [key, value] of Object.entries(p)) {
    if (parts.length >= 6) break;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    } else if (Array.isArray(value)) {
      // 数组取前 3 项
      const preview = value.slice(0, 3).map((v) => typeof v === "object" ? JSON.stringify(v).slice(0, 30) : String(v));
      parts.push(`${key}=[${preview.join(",")}${value.length > 3 ? ",…" : ""}]`);
    } else if (value && typeof value === "object" && WHITELIST_KEYS.has(key)) {
      // 对象白名单展开
      const sub = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => typeof v === "string" || typeof v === "number")
        .slice(0, 3)
        .map(([k, v]) => `${k}:${v}`);
      if (sub.length > 0) parts.push(`${key}={${sub.join(",")}}`);
    }
  }
  return parts.join(", ").slice(0, 150);
}

/** 摘要完整性校验：keyFacts 必须都能在源事件中找到 */
export function verifySummary(summary: SummaryRecord, events: GameEvent[]): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const eventIds = new Set(events.map((e) => e.id));
  for (const sourceId of summary.sourceEventIds) {
    if (!eventIds.has(sourceId)) {
      problems.push(`摘要引用了不存在的事件：${sourceId}`);
    }
  }
  // S 级事件不得被压缩丢失：范围内所有 S 级事件都应在 sourceEventIds 中
  const inRange = events.filter((e) => e.seq >= summary.fromSeq && e.seq <= summary.toSeq);
  const sLevel = inRange.filter((e) => e.importance === "S");
  const sourceSet = new Set(summary.sourceEventIds);
  for (const event of sLevel) {
    if (!sourceSet.has(event.id)) {
      problems.push(`S 级事件未包含在摘要关键事实中：${event.id}（${event.type}）`);
    }
  }
  return { ok: problems.length === 0, problems };
}
