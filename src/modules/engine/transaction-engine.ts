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

  constructor(state: GameState) {
    this.state = state;
  }

  /** 提交成功后切换状态引用（事务引擎与 runtime 共享同一状态视图） */
  swapState(state: GameState): void {
    this.state = state;
  }

  /** 原子提交：events 追加 + 全量实体 + 状态头（同一事务） */
  async commit(action: GameAction, events: GameEvent[]): Promise<CommitResult> {
    const state = this.state;
    await runInTransaction(WRITE_STORES, "readwrite", (tx) => {
      const eventStore = tx.objectStore("events");
      for (const event of events) eventStore.put(deepClone(event));
      const characterStore = tx.objectStore("characters");
      for (const c of state.characters.values()) characterStore.put(deepClone(c));
      const questStore = tx.objectStore("quests");
      for (const q of state.quests.values()) questStore.put(deepClone(q));
      const itemStore = tx.objectStore("items");
      for (const i of state.itemInstances.values()) itemStore.put(deepClone(i));
      const locationStore = tx.objectStore("locations");
      for (const l of state.locationRuntime.values()) locationStore.put(deepClone(l));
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
