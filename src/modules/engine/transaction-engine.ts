/**
 * 事务引擎：状态 + 事件的原子提交，actionId 幂等。
 * 一次行动的全部事件与实体变更在同一个 IndexedDB 事务中写入；
 * 任一写入失败整体回滚，不留下半完成状态。
 */

import type { ActionId, CommitResult, GameAction, GameEvent, WorldDefinition } from "@/types";
import type { GameStateHead, NarrativeEntry, TimelineMeta } from "@/types/save";
import type { GameState } from "./game-state";
import type { LocationRuntime } from "@/types/character";
import { entityCacheKey, ENTITY_CACHE_STORES, ENTITY_CACHE_VERSION } from "@/db/entity-cache-key";
import { replaceEntityCache, scopedCacheEntity, type CacheEntity } from "./entity-cache";
import { eventsRepository } from "@/db/repositories/events-repository";
import { GameStatesRepository } from "@/db/repositories/game-states-repository";
import { requestToPromise, runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import { deepClone } from "@/db/clone";
import { uuid } from "@/db/uuid";
import { assertTimelineWrite, TIMELINE_WRITE_STORES, timelineWriteFence, TimelineConflictError, type TimelineWriteFence } from "@/db/timeline-write-fence";

const WRITE_STORES: StoreName[] = [...TIMELINE_WRITE_STORES, ...ENTITY_CACHE_STORES];

interface CommitOptions {
  since?: GameState;
  createTimeline?: TimelineMeta;
  createWorld?: WorldDefinition;
  narrative?: NarrativeEntry;
  signal?: AbortSignal;
}

export class TransactionEngine {
  private state: GameState;
  /**
   * P0/P2 提交串行化锁（单例 mutex 语义）：
   * 保证 head 合并按 commit 调用顺序执行，外部并发调用不会导致 head 合并顺序颠倒。
   * 锁在 IDBTransaction.oncomplete 后才释放（runInTransaction 内部已 await oncomplete）。
   */
  private commitLock: Promise<void> = Promise.resolve();

  constructor(state: GameState, private fence: TimelineWriteFence, private readonly eventChainIntact = true) {
    this.state = state;
  }

  get committedFence(): TimelineWriteFence {
    return this.fence;
  }

  /** 提交成功后切换状态引用（事务引擎与 runtime 共享同一状态视图） */
  swapState(state: GameState): void {
    this.state = state;
  }

  /**
   * 原子提交：events 追加 + 实体变更 + 状态头（同一事务）。
   *
   * P0/P2 串行化：通过 commitLock 保证并发调用按序执行，
   * 锁在事务 oncomplete 后释放（runInTransaction 内部已 await completion）。
   *
   * P2-18：实体文档**只写发生变更的条目**（与 `since` 逐条比较），
   * 消除「每回合全量重写全部角色/任务/物品/地点」的写放大；
   * 未提供 `since` 时保持全量写入（重建/迁移场景）。
   */
  async commit(action: GameAction, events: GameEvent[], options: CommitOptions = {}): Promise<CommitResult> {
    // 串行化：等待前一次提交完成（oncomplete）后才开始本次事务
    const previousLock = this.commitLock;
    let releaseLock: () => void;
    this.commitLock = new Promise<void>((resolve) => { releaseLock = resolve; });
    await previousLock;

    try {
      return await this.commitInner(action, events, options);
    } finally {
      releaseLock!();
    }
  }

  private async commitInner(action: GameAction, events: GameEvent[], options: CommitOptions): Promise<CommitResult> {
    const state = this.state;
    const { since, narrative, signal } = options;
    signal?.throwIfAborted();
    if (!this.eventChainIntact) throw new Error("时间线事件日志不完整，请先检查并修复存档。");
    const revision = uuid();
    if (this.fence.headSeq !== undefined && this.fence.headSeq !== this.fence.seq) throw new TimelineConflictError();
    const stores: StoreName[] = narrative ? [...WRITE_STORES, "narrativeHistory"] : WRITE_STORES;
    const head = await runInTransaction(stores, "readwrite", async (tx) => {
      if (options.createWorld && await requestToPromise(tx.objectStore("worlds").getKey(state.worldId)) === undefined) {
        tx.objectStore("worlds").add(deepClone(options.createWorld));
      }
      const existing = await assertTimelineWrite(tx, state.worldId, state.timelineId, this.fence, !!options.createTimeline);
      signal?.throwIfAborted();
      if (options.createTimeline) tx.objectStore("timelines").put(options.createTimeline);
      const eventStore = tx.objectStore("events");
      for (const event of events) eventStore.add(deepClone(event));
      if (narrative) tx.objectStore("narrativeHistory").add(deepClone(narrative));
      if (!since || existing?.entityCacheVersion !== ENTITY_CACHE_VERSION) {
        await replaceEntityCache(tx, state);
      } else {
        syncProjection(tx.objectStore("characters"), state, state.characters, since.characters);
        syncProjection(tx.objectStore("quests"), state, state.quests, since.quests);
        syncProjection(tx.objectStore("items"), state, state.itemInstances, since.itemInstances);
        await syncLocations(tx.objectStore("locations"), state, since.locationRuntime);
      }
      // 状态头合并写入：先读已有 head，再覆盖本次推进的字段。
      // 旧实现整行覆盖固定字段集，会抹掉其它写入者维护的字段（snapshot-manager 写的
      // lastSnapshotId、回合管道状态机 pendingTurn、memoryIndexVersion 等），下次 commit 即丢。
      const nextHead: GameStateHead = {
        ...existing,
        id: GameStatesRepository.headId(state.worldId, state.timelineId),
        worldId: state.worldId,
        timelineId: state.timelineId,
        turnCount: state.turnCount,
        lastEventSeq: state.lastEventSeq,
        revision,
        entityCacheVersion: ENTITY_CACHE_VERSION,
        worldTime: state.worldTime,
        rulesetVersion: state.rulesetVersion,
        memoryIndexVersion: existing?.memoryIndexVersion ?? 0,
        updatedAt: Date.now(),
      };
      tx.objectStore("gameStates").put(nextHead);
      return nextHead;
    });
    const last = events.at(-1);
    this.fence = last
      ? timelineWriteFence(head, last)
      : { ...this.fence, headSeq: head.lastEventSeq, revision: head.revision };

    return {
      actionId: action.id as ActionId,
      committed: true,
      duplicate: false,
      events,
      stateDiff: {
        worldTime: state.worldTime,
        turnCount: state.turnCount,
        lastEventSeq: state.lastEventSeq,
        eventTypes: events.map((e) => e.type),
      },
    };
  }

  /** 已提交查询（持久层幂等） */
  async findCommitted(actionId: ActionId): Promise<GameEvent[]> {
    const events = await eventsRepository.byIndex("sourceActionId", actionId);
    return events.filter((e) => e.timelineId === this.state.timelineId).sort((a, b) => a.seq - b.seq);
  }
}

/** 与上一状态逐条比较，挑出新增或内容变化的实体（`since` 缺省 = 全部） */
function changedEntities<T>(next: Map<string, T>, previous: Map<string, T>): T[] {
  const changed: T[] = [];
  for (const [id, entity] of next) {
    const before = previous.get(id);
    if (!before || JSON.stringify(before) !== JSON.stringify(entity)) changed.push(entity);
  }
  return changed;
}

function syncProjection<T extends CacheEntity>(
  store: IDBObjectStore,
  scope: Pick<GameState, "worldId" | "timelineId">,
  next: Map<string, T>,
  previous: Map<string, T>,
): void {
  for (const entity of changedEntities(next, previous)) store.put(scopedCacheEntity(scope, entity));
  for (const [key, entity] of previous) {
    if (!next.has(key)) store.delete(entityCacheKey(scope.worldId, scope.timelineId, entity.id));
  }
}

/** A full replay can assign a different runtime ID to a static location. */
async function syncLocations(
  store: IDBObjectStore,
  state: GameState,
  previous: Map<string, LocationRuntime>,
): Promise<void> {
  const next = state.locationRuntime;
  const changed = changedEntities(next, previous);
  const affected = [...changed.map((location) => location.locationId), ...[...previous.keys()].filter((id) => !next.has(id))];
  await Promise.all(affected.map(async (locationId) => {
    const keys = await requestToPromise(store.index("locationId").getAllKeys(locationId)) as Array<[string, string, string]>;
    for (const key of keys) {
      const [worldId, timelineId, id] = key;
      if (worldId === state.worldId && timelineId === state.timelineId && id !== next.get(locationId)?.id) {
        store.delete(key);
      }
    }
  }));
  for (const location of changed) store.put(scopedCacheEntity(state, location));
}
