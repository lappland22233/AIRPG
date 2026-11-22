/**
 * AI 提议事件仓库：confirm 级提议的待确认项（工作流状态，不属于权威 GameState）。
 * auto/conditional 级提议直接落地，不进本仓库。
 */

import type { TimelineId, TurnId, WorldId } from "@/types/common";
import type { AiProposalRecord } from "@/types/save";
import { BaseRepository } from "./base-repository";
import { runInTransaction } from "../indexed-db";
import { deepClone } from "../clone";
import { assertTimelineWrite, TIMELINE_WRITE_STORES, type TimelineWriteFence } from "../timeline-write-fence";

interface ProposalWriteGuard {
  fence: TimelineWriteFence;
  signal?: AbortSignal;
}

export class AiProposalsRepository extends BaseRepository<AiProposalRecord> {
  constructor() {
    super("aiProposals");
  }

  override async put(record: AiProposalRecord, guard?: ProposalWriteGuard): Promise<void> {
    if (!guard) return super.put(record);
    await this.putMany([record], guard);
  }

  override async putMany(records: AiProposalRecord[], guard?: ProposalWriteGuard): Promise<void> {
    if (!guard) return super.putMany(records);
    if (!records.length) return;
    const [{ worldId, timelineId }] = records;
    if (records.some((record) => record.worldId !== worldId || record.timelineId !== timelineId)) {
      throw new Error("提议批次必须属于同一时间线");
    }
    await runInTransaction([...TIMELINE_WRITE_STORES, "aiProposals"], "readwrite", async (tx) => {
      await assertTimelineWrite(tx, worldId, timelineId, guard.fence);
      guard.signal?.throwIfAborted();
      const store = tx.objectStore("aiProposals");
      for (const record of records) store.put(deepClone(record));
    });
  }

  async byTimeline(timelineId: TimelineId): Promise<AiProposalRecord[]> {
    const records = await this.byIndex("timelineId", timelineId);
    return records.sort((a, b) => a.createdAt - b.createdAt);
  }

  async pendingByTimeline(timelineId: TimelineId): Promise<AiProposalRecord[]> {
    const records = await this.byIndex("timelineId_status", [timelineId, "pending"]);
    return records.sort((a, b) => a.createdAt - b.createdAt);
  }

  async byTurn(turnId: TurnId): Promise<AiProposalRecord[]> {
    return this.byIndex("turnId", turnId);
  }

  async byWorld(worldId: WorldId): Promise<AiProposalRecord[]> {
    return this.byIndex("worldId", worldId);
  }

  /**
   * 回合失效：把 turnId 严格早于给定回合的 pending 提议标记为 stale。
   * AI 提议是对当时状态的断言，玩家状态前进后落地违反连续性。
   */
  async markStaleBeforeTurn(timelineId: TimelineId, turnId: TurnId, guard?: ProposalWriteGuard): Promise<number> {
    const pending = await this.pendingByTimeline(timelineId);
    const stale = pending.filter((p) => p.turnId < turnId);
    if (stale.length === 0) return 0;
    const now = Date.now();
    await this.putMany(
      stale.map((p) => ({ ...p, status: "stale" as const, resolvedAt: now })),
      guard,
    );
    return stale.length;
  }

  /** 重试叙事后按 turnId 整体替换 pending 卡片；已决（landed/rejected/stale）的保留 */
  async replacePendingForTurn(records: AiProposalRecord[]): Promise<void> {
    if (records.length === 0) return;
    const turnIds = new Set(records.map((r) => r.turnId));
    const stale: string[] = [];
    for (const turnId of turnIds) {
      for (const p of await this.byTurn(turnId)) {
        if (p.status === "pending") stale.push(p.id);
      }
    }
    await this.deleteMany(stale);
    await this.putMany(records);
  }

  async deleteByTimeline(timelineId: TimelineId): Promise<number> {
    const all = await this.byTimeline(timelineId);
    await this.deleteMany(all.map((r) => r.id));
    return all.length;
  }
}

export const aiProposalsRepository = new AiProposalsRepository();
