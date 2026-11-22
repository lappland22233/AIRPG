import type { GameEvent } from "@/types";
import type { GameStateHead, TimelineMeta } from "@/types/save";
import { requestToPromise } from "./indexed-db";
import { GameStatesRepository } from "./repositories/game-states-repository";
import type { StoreName } from "./schema";

export const TIMELINE_WRITE_STORES: StoreName[] = ["worlds", "timelines", "gameStates", "events"];

export interface TimelineWriteFence {
  revision?: string;
  headSeq?: number;
  seq: number;
  eventId?: string;
}

export function timelineWriteFence(
  head: GameStateHead | undefined,
  tail?: Pick<GameEvent, "id" | "seq">,
): TimelineWriteFence {
  return { revision: head?.revision, headSeq: head?.lastEventSeq, seq: tail?.seq ?? 0, eventId: tail?.id };
}

export class TimelineConflictError extends Error {
  constructor() {
    super("本地数据库写入冲突：时间线已由其他标签页更新、回档或删除。请刷新页面重建运行时后重试。");
    this.name = "TimelineConflictError";
  }
}

/** Check an immutable read base before enqueueing any writes in the same transaction. */
export async function assertTimelineWrite(
  tx: IDBTransaction,
  worldId: string,
  timelineId: string,
  expected: TimelineWriteFence,
  creating = false,
): Promise<GameStateHead | undefined> {
  const range = IDBKeyRange.bound([timelineId, -Infinity], [timelineId, Infinity]);
  const [worldKey, timeline, head, tail] = await Promise.all([
    requestToPromise(tx.objectStore("worlds").getKey(worldId)),
    requestToPromise(tx.objectStore("timelines").get(timelineId) as IDBRequest<TimelineMeta | undefined>),
    requestToPromise(tx.objectStore("gameStates").get(GameStatesRepository.headId(worldId, timelineId)) as IDBRequest<GameStateHead | undefined>),
    requestToPromise(tx.objectStore("events").index("timelineId_seq").openKeyCursor(range, "prev")),
  ]);
  const seq = tail ? (tail.key as [string, number])[1] : 0;
  if (worldKey === undefined || (timeline ? timeline.worldId !== worldId : !creating)
    || head?.revision !== expected.revision || head?.lastEventSeq !== expected.headSeq
    || seq !== expected.seq || tail?.primaryKey !== expected.eventId) {
    throw new TimelineConflictError();
  }
  return head;
}

/** Derived work can survive new turns, but must still refer to the same events. */
export async function hasTimelineSourceEvents(
  tx: IDBTransaction,
  timelineId: string,
  ids: readonly string[],
): Promise<boolean> {
  if (!ids.length) return false;
  const store = tx.objectStore("events");
  const events = await Promise.all([...new Set(ids)].map(id =>
    requestToPromise(store.get(id) as IDBRequest<GameEvent | undefined>),
  ));
  return events.every(event => event?.timelineId === timelineId);
}
