/**
 * 事件存储：按时间线分配单调递增 seq，追加持久化，支持回放重建。
 */

import type { EventId, GameEvent, TimelineId, WorldId } from "@/types";
import { eventsRepository } from "@/db/repositories/events-repository";
import { deepClone } from "@/db/clone";

export interface EventChainReport {
  ok: boolean;
  problems: string[];
  /** 首次断裂处期望的 seq（无断裂为 0） */
  firstGapAt: number;
  /** 最后一个连续前缀的 seq（从 1 连续到该值） */
  lastValidSeq: number;
  duplicateEventIds: EventId[];
}

/**
 * 事件链校验（纯函数）：事件 ID 唯一 + seq 从 1 连续。
 * 复用方：EventStore 实例方法、GameRuntime.load 的加载校验、存档完整性诊断与修复计划。
 */
export function verifyEventChain(events: GameEvent[]): EventChainReport {
  const problems: string[] = [];
  const duplicateEventIds: EventId[] = [];
  const seen = new Set<EventId>();
  let expected = 1;
  let firstGapAt = 0;
  let lastValidSeq = 0;
  for (const event of events) {
    if (seen.has(event.id)) {
      problems.push(`重复事件 ID：${event.id}`);
      duplicateEventIds.push(event.id);
    }
    seen.add(event.id);
    if (event.seq !== expected) {
      problems.push(`seq 不连续：期望 ${expected}，得到 ${event.seq}（事件 ${event.id}）`);
      if (firstGapAt === 0) firstGapAt = expected;
      expected = event.seq;
    } else if (firstGapAt === 0) {
      // 连续前缀只统计到首次断裂为止（断裂之后的「重新对齐」不算连续）
      lastValidSeq = event.seq;
    }
    expected += 1;
  }
  return { ok: problems.length === 0, problems, firstGapAt, lastValidSeq, duplicateEventIds };
}

export class EventStore {
  constructor(
    private readonly worldId: WorldId,
    private readonly timelineId: TimelineId,
  ) {}

  /** 读取时间线全部事件（按 seq 升序；阶段 6 起支持从快照增量读取） */
  async loadAll(): Promise<GameEvent[]> {
    const events = await eventsRepository.byTimeline(this.timelineId);
    return events.sort((a, b) => a.seq - b.seq);
  }

  /** 分配 seq（基于已持久化的最大 seq） */
  async allocateSeq(count: number): Promise<number[]> {
    const last = await eventsRepository.maxSeq(this.timelineId);
    const seqs: number[] = [];
    for (let i = 1; i <= count; i++) seqs.push(last + i);
    return seqs;
  }

  /** 按来源行动查询（幂等校验用） */
  async findByActionId(actionId: string): Promise<GameEvent[]> {
    const events = await eventsRepository.byIndex("sourceActionId", actionId);
    return events.filter((e) => e.timelineId === this.timelineId).sort((a, b) => a.seq - b.seq);
  }

  /** 追加事件（调用方负责放在同一事务中；此方法仅单写） */
  async append(event: GameEvent): Promise<void> {
    await eventsRepository.put(deepClone(event));
  }

  /** 追加一批（单事务） */
  async appendMany(events: GameEvent[]): Promise<void> {
    await eventsRepository.putMany(events.map((e) => deepClone(e)));
  }

  /** 引用完整性校验：事件 ID 唯一、seq 连续（见 verifyEventChain，纯函数共用实现） */
  verifyChain(events: GameEvent[]): EventChainReport {
    return verifyEventChain(events);
  }
}
