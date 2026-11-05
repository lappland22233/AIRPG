/**
 * 事务引擎：状态 + 事件的原子提交，actionId 幂等。
 * 一次行动的全部事件与实体变更在同一个 IndexedDB 事务中写入；
 * 任一写入失败整体回滚，不留下半完成状态。
 */

import type { ActionId, CommitResult, GameAction, GameEvent } from "@/types";
import type { GameStateHead } from "@/types/save";
import type { GameState } from "./game-state";
import { eventsRepository } from "@/db/repositories/events-repository";
import { GameStatesRepository } from "@/db/repositories/game-states-repository";
import { runInTransaction } from "@/db/indexed-db";
import type { StoreName } from "@/db/schema";
import { deepClone } from "@/db/clone";

const WRITE_STORES: StoreName[] = ["events", "characters", "quests", "items", "locations", "gameStates"];

export class TransactionEngine {
  private state: GameState;
  /**
   * P0/P2 提交串行化锁（单例 mutex 语义）：
   * 保证 head 合并按 commit 调用顺序执行，外部并发调用不会导致 head 合并顺序颠倒。
   * 锁在 IDBTransaction.oncomplete 后才释放（runInTransaction 内部已 await oncomplete）。
   */
  private commitLock: Promise<void> = Promise.resolve();

  constructor(state: GameState) {
    this.state = state;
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
  async commit(action: GameAction, events: GameEvent[], options: { since?: GameState } = {}): Promise<CommitResult> {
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

  private async commitInner(action: GameAction, events: GameEvent[], options: { since?: GameState } = {}): Promise<CommitResult> {
    const state = this.state;
    const since = options.since;
    await runInTransaction(WRITE_STORES, "readwrite", (tx) => {
      const eventStore = tx.objectStore("events");
      for (const event of events) eventStore.put(deepClone(event));
      const characterStore = tx.objectStore("characters");
      for (const c of changedEntities(state.characters, since?.characters)) characterStore.put(deepClone(c));
      const questStore = tx.objectStore("quests");
      for (const q of changedEntities(state.quests, since?.quests)) questStore.put(deepClone(q));
      const itemStore = tx.objectStore("items");
      for (const i of changedEntities(state.itemInstances, since?.itemInstances)) itemStore.put(deepClone(i));
      const locationStore = tx.objectStore("locations");
      for (const l of changedEntities(state.locationRuntime, since?.locationRuntime)) locationStore.put(deepClone(l));
      // 删除：上一状态有、当前状态没有的实体（未来引入删除路径时保持存储一致）
      deleteMissing(characterStore, since?.characters, state.characters);
      deleteMissing(questStore, since?.quests, state.quests);
      deleteMissing(itemStore, since?.itemInstances, state.itemInstances);
      deleteMissing(locationStore, since?.locationRuntime, state.locationRuntime);
      // 状态头合并写入：先读已有 head，再覆盖本次推进的字段。
      // 旧实现整行覆盖固定字段集，会抹掉其它写入者维护的字段（snapshot-manager 写的
      // lastSnapshotId、回合管道状态机 pendingTurn、memoryIndexVersion 等），下次 commit 即丢。
      const headStore = tx.objectStore("gameStates");
      const headId = GameStatesRepository.headId(state.worldId, state.timelineId);
      const existingRequest = headStore.get(headId) as IDBRequest<GameStateHead | undefined>;
      existingRequest.onsuccess = () => {
        const existing = existingRequest.result;
        headStore.put({
          ...(existing ?? { memoryIndexVersion: 0 }),
          id: headId,
          worldId: state.worldId,
          timelineId: state.timelineId,
          turnCount: state.turnCount,
          lastEventSeq: state.lastEventSeq,
          worldTime: state.worldTime,
          rulesetVersion: state.rulesetVersion,
          memoryIndexVersion: existing?.memoryIndexVersion ?? 0,
          updatedAt: Date.now(),
        } satisfies GameStateHead);
      };
    });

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
function changedEntities<T extends { id: string }>(next: Map<string, T>, previous?: Map<string, T>): T[] {
  if (!previous) return [...next.values()];
  const changed: T[] = [];
  for (const [id, entity] of next) {
    const before = previous.get(id);
    if (!before || JSON.stringify(before) !== JSON.stringify(entity)) changed.push(entity);
  }
  return changed;
}

/** 删除上一状态存在、当前状态已消失的实体 */
function deleteMissing<T extends { id: string }>(
  store: IDBObjectStore,
  previous: Map<string, T> | undefined,
  next: Map<string, T>,
): void {
  if (!previous) return;
  for (const id of previous.keys()) {
    if (!next.has(id)) store.delete(id);
  }
}
