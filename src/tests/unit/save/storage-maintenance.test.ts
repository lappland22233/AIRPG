/**
 * P1-4 / P1-3 存储维护与配额告警回归测试。
 *
 * 覆盖：ensurePersistence 三种环境状态、ensureHeadroom 的裁剪升级路径、
 * 存储告警事件的分层桥接（modules 层不依赖 app 层）、
 * attachSnapshotPolicy 在配额不足时吞掉异常并触发裁剪（回合提交不得表现为失败）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  describePersistence,
  ensureHeadroom,
  ensurePersistence,
} from "@/modules/save/maintenance-service";
import { attachSnapshotPolicy } from "@/modules/save/snapshot-manager";
import {
  LOCAL_STORAGE_UPDATED_EVENT,
  STORAGE_WARNING_EVENT,
  notifyLocalStorageUpdated,
  notifyStorageWarning,
} from "@/modules/save/storage-events";
import { snapshotsRepository } from "@/db/repositories/snapshots-repository";
import { timelinesRepository } from "@/db/repositories/timelines-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import type { SerializedGameState, Snapshot, TimelineId, WorldId } from "@/types/save";

const WORLD_ID = "w-maint" as WorldId;
const TIMELINE_ID = "tl-maint" as TimelineId;

interface Dispatched {
  type: string;
  detail?: { message?: string; source?: string; quota?: boolean };
}

let dispatched: Dispatched[] = [];

/** 用假的 window 捕获存储事件（node 测试环境没有 window） */
function stubWindow(): void {
  dispatched = [];
  vi.stubGlobal("window", {
    dispatchEvent: (event: Dispatched) => {
      dispatched.push(event);
      return true;
    },
  });
}

interface StorageStubOptions {
  usage: number;
  quota: number;
  /** persisted() 的初始返回值 */
  persisted: boolean;
  /** persist() 的返回值；同时决定 persist() 之后 persisted() 的返回值 */
  persistReturns: boolean;
}

function stubNavigatorStorage(options: StorageStubOptions): void {
  let persisted = options.persisted;
  vi.stubGlobal("navigator", {
    storage: {
      estimate: async () => ({ usage: options.usage, quota: options.quota }),
      persisted: async () => persisted,
      persist: async () => {
        persisted = options.persistReturns;
        return options.persistReturns;
      },
    },
  });
}

async function putSnapshot(seq: number, turnCount: number, trigger: Snapshot["trigger"] = "periodic"): Promise<void> {
  const state = { seq, turnCount } as unknown as SerializedGameState;
  await snapshotsRepository.put({
    id: `snap_${seq}`,
    worldId: WORLD_ID,
    timelineId: TIMELINE_ID,
    seq,
    turnCount,
    rulesetVersion: 1,
    memoryIndexVersion: 1,
    state,
    checksum: "not-verified-in-these-tests",
    createdAt: seq,
    trigger,
  });
}

describe("存储告警事件（分层桥接）", () => {
  beforeEach(() => stubWindow());
  afterEach(() => vi.unstubAllGlobals());

  it("notifyStorageWarning 抛出带 message/source/quota 的告警事件", () => {
    notifyStorageWarning("配额不足", { source: "snapshot-policy", quota: true });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].type).toBe(STORAGE_WARNING_EVENT);
    expect(dispatched[0].detail).toEqual({ message: "配额不足", source: "snapshot-policy", quota: true });
  });

  it("notifyLocalStorageUpdated 抛出刷新事件（不带 detail）", () => {
    notifyLocalStorageUpdated();
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].type).toBe(LOCAL_STORAGE_UPDATED_EVENT);
  });
});

describe("ensurePersistence（P1-4）", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("环境不支持时立即返回 unsupported，不发起请求", async () => {
    vi.stubGlobal("navigator", {});
    expect(await ensurePersistence()).toEqual({ persisted: false, unsupported: true, requested: false });
    expect(await describePersistence()).toMatch(/当前环境不支持/);
  });

  it("已持久化时不重复请求授权", async () => {
    const persist = vi.fn(async () => true);
    vi.stubGlobal("navigator", { storage: { persisted: async () => true, persist } });

    expect(await ensurePersistence()).toEqual({ persisted: true, unsupported: false, requested: false });
    expect(persist).not.toHaveBeenCalled();
    expect(await describePersistence()).toMatch(/已启用/);
  });

  it("未持久化时发起请求并回报结果（获批）", async () => {
    stubNavigatorStorage({ usage: 0, quota: 0, persisted: false, persistReturns: true });
    expect(await ensurePersistence()).toEqual({ persisted: true, unsupported: false, requested: true });
    expect(await describePersistence()).toMatch(/已启用/);
  });

  it("浏览器拒绝授权时不抛错，文案提示定期导出备份", async () => {
    stubNavigatorStorage({ usage: 0, quota: 0, persisted: false, persistReturns: false });
    expect(await ensurePersistence()).toEqual({ persisted: false, unsupported: false, requested: true });
    expect(await describePersistence()).toMatch(/未获浏览器授权/);
  });

  it("persist() 抛错也被吞掉并回报当前状态", async () => {
    vi.stubGlobal("navigator", {
      storage: {
        persisted: async () => false,
        persist: async () => {
          throw new Error("用户拒绝");
        },
      },
    });
    expect(await ensurePersistence()).toEqual({ persisted: false, unsupported: false, requested: true });
  });
});

describe("ensureHeadroom（P1-4）", () => {
  beforeEach(async () => {
    await resetDatabase();
    stubWindow();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("环境不支持存储估算 → unsupported，且不做任何裁剪", async () => {
    vi.stubGlobal("navigator", {});
    await putSnapshot(1, 1);

    const report = await ensureHeadroom(1024);
    expect(report).toEqual({
      ok: false,
      requiredBytes: 1024,
      availableBytes: null,
      prunedSnapshots: 0,
      deletedLogBytes: 0,
      unsupported: true,
    });
    expect(await snapshotsRepository.byTimeline(TIMELINE_ID)).toHaveLength(1);
  });

  it("余量充足 → 直接返回 ok，不裁剪", async () => {
    stubNavigatorStorage({ usage: 10, quota: 100, persisted: true, persistReturns: true });
    await timelinesRepository.put({ id: TIMELINE_ID, worldId: WORLD_ID, createdAt: 1 } as never);
    for (let seq = 1; seq <= 15; seq++) await putSnapshot(seq, seq);

    const report = await ensureHeadroom(50);
    expect(report.ok).toBe(true);
    expect(report.availableBytes).toBe(90);
    expect(report.prunedSnapshots).toBe(0);
    expect(await snapshotsRepository.byTimeline(TIMELINE_ID)).toHaveLength(15);
  });

  it("余量不足 → 先常规裁剪快照，仍不足则激进裁剪并压缩请求日志", async () => {
    stubNavigatorStorage({ usage: 95, quota: 100, persisted: true, persistReturns: true });
    await timelinesRepository.put({ id: TIMELINE_ID, worldId: WORLD_ID, createdAt: 1 } as never);
    for (let seq = 1; seq <= 15; seq++) await putSnapshot(seq, seq);
    await putSnapshot(16, 16, "manual");

    const report = await ensureHeadroom(50);
    expect(report.unsupported).toBe(false);
    expect(report.ok).toBe(false); // 存根配额恒定，腾不出 50
    // 常规轮删 seq 1..6（保留最近 10 个 = 7..16）；激进轮只留最近 1 个 + 全部 manual
    expect(report.prunedSnapshots).toBe(15);
    // 手动快照是玩家显式留下的存档点，任何自动策略（包括配额压力下的激进裁剪）都不得删
    const remaining = await snapshotsRepository.byTimeline(TIMELINE_ID);
    expect(remaining.map((snapshot) => snapshot.seq)).toEqual([16]);
    expect(remaining.map((snapshot) => snapshot.trigger)).toEqual(["manual"]);
    // 裁剪发生后必须通知界面刷新用量
    expect(dispatched.some((event) => event.type === LOCAL_STORAGE_UPDATED_EVENT)).toBe(true);
  });

  it("配额未知（quota = 0）→ 视为无法判定，不裁剪", async () => {
    stubNavigatorStorage({ usage: 10, quota: 0, persisted: true, persistReturns: true });
    for (let seq = 1; seq <= 15; seq++) await putSnapshot(seq, seq);

    const report = await ensureHeadroom(1);
    expect(report).toMatchObject({ ok: false, unsupported: true, prunedSnapshots: 0 });
    expect(await snapshotsRepository.byTimeline(TIMELINE_ID)).toHaveLength(15);
  });
});

describe("attachSnapshotPolicy：配额不足不得让回合看起来失败（P1-3）", () => {
  beforeEach(async () => {
    await resetDatabase();
    stubWindow();
  });
  afterEach(() => vi.restoreAllMocks());

  it("快照写入抛配额错误 → 告警 + 裁剪，回合提交仍然成功", async () => {
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, {
      name: "旅行者",
      startLocationId: world.locations[0].id,
      startingGold: 100,
    });
    for (let seq = 1; seq <= 6; seq++) await putSnapshot(seq, seq);

    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (this.name === "snapshots") {
        throw new DOMException("配额不足", "QuotaExceededError");
      }
      return originalPut.apply(this, args);
    } as IDBObjectStore["put"]);

    attachSnapshotPolicy(runtime, { interval: 1 });
    // 修前：钩子内的异常会冒泡，让一次已成功落库的回合在界面上表现为失败
    const result = await runtime.submit({
      type: "rest",
      actorId: runtime.getPlayer()!.id,
      parameters: { hours: 1 },
    });
    expect(result.events.length).toBeGreaterThan(0);

    const quotaWarnings = dispatched.filter((event) => event.detail?.quota === true);
    expect(quotaWarnings.length).toBeGreaterThan(0);
    expect(quotaWarnings[0].detail?.message).toMatch(/配额不足/);
    expect(quotaWarnings[0].detail?.source).toBe("snapshot-policy");
  });

  it("非配额错误同样被吞掉并告警", async () => {
    const world = testWorld();
    await worldsRepository.put(world);
    const runtime = await GameRuntime.startNewGame(world, {
      name: "旅行者",
      startLocationId: world.locations[0].id,
      startingGold: 100,
    });

    const originalPut = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore["put"]>
    ) {
      if (this.name === "snapshots") throw new Error("磁盘着火了");
      return originalPut.apply(this, args);
    } as IDBObjectStore["put"]);

    attachSnapshotPolicy(runtime, { interval: 1 });
    await expect(
      runtime.submit({ type: "rest", actorId: runtime.getPlayer()!.id, parameters: { hours: 1 } }),
    ).resolves.toBeTruthy();

    const warnings = dispatched.filter((event) => event.type === STORAGE_WARNING_EVENT);
    expect(warnings.some((event) => event.detail?.message?.includes("磁盘着火了"))).toBe(true);
    expect(warnings.every((event) => event.detail?.quota !== true)).toBe(true);
  });
});
