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

/** 生成摘要（抽取式：按事件类型聚合叙述关键事实） */
export function summarizeEvents(input: SummaryInput): SummaryRecord {
  const { events, worldId, timelineId, createdAt } = input;
  if (events.length === 0) {
    return {
      id: `sum_${createdAt}`,
      worldId,
      timelineId,
      fromSeq: 0,
      toSeq: 0,
      turnRange: ["", ""],
      content: "",
      keyFacts: [],
      createdAt,
      sourceEventIds: [],
    };
  }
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
  for (const [type, count] of counts) {
    parts.push(`${type}×${count}`);
  }
  if (keyEvents.length > 0) {
    parts.push("关键事件：");
    for (const event of keyEvents) {
      parts.push(`- [${event.type}] ${describePayload(event)}`);
    }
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
    content: parts.join("\n"),
    keyFacts: keyEvents.map((e) => `${e.type}:${describePayload(e)}`),
    createdAt,
    sourceEventIds: keyEvents.map((e) => e.id as EventId),
  };
}

function describePayload(event: GameEvent): string {
  const p = event.payload;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(p)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parts.push(`${key}=${value}`);
    }
  }
  return parts.join(", ").slice(0, 120);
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
