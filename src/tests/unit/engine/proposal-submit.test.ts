/**
 * GameRuntime.submitProposals（AI 提议事件落地）单元测试。
 *
 * 覆盖：落地成功且 **turnCount 不变（核心断言）**、seq 连续分配；
 * 幂等（同 actionId 二次提交 = duplicate、事件数不变，含跨会话持久层幂等）；
 * schema 失败 / 归约失败整批拒绝且 getState() 与 lastEventSeq 不变；
 * transaction.commit 写失败：事务回滚 + swapState 回退到提交前引用；
 * deriveAll 不收敛（派生风暴）在提议路径整批拒绝（ruleset_conflict）。
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionRejectedError, GameRuntime } from "@/modules/engine/turn-pipeline";
import { TransactionEngine } from "@/modules/engine/transaction-engine";
import { EventStore } from "@/modules/engine/event-store";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, startTemplateWorld } from "@/tests/helpers/engine-test-utils";
import type { GameState } from "@/modules/engine/game-state";
import type { ProposedEvent, WorldDefinition } from "@/types";

/** 派生风暴测试钩子：开启后 deriveWeeklyEvents 每轮都返回新事件，制造不动点不收敛 */
const weeklyControl = vi.hoisted(() => ({ bomb: false }));

vi.mock("@/modules/engine/weekly-quest-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/engine/weekly-quest-engine")>();
  return {
    ...actual,
    deriveWeeklyEvents: (state: unknown) => {
      if (!weeklyControl.bomb) return actual.deriveWeeklyEvents(state as GameState);
      return [
        {
          type: "CHARACTER_TALKED",
          actorId: "",
          payload: { characterId: "loop", topic: "派生风暴" },
          reason: "测试派生风暴",
          importance: "C",
        },
      ] as ProposedEvent[];
    },
  };
});

let world: WorldDefinition;
let runtime: GameRuntime;
let playerId: string;
let goldId: string;
let potionId: string;

function talkEvent(topic = "提议"): ProposedEvent {
  return {
    type: "CHARACTER_TALKED",
    actorId: playerId,
    payload: { characterId: playerId, topic },
    reason: "AI 提议",
    importance: "C",
  };
}

function goldEvent(delta: number): ProposedEvent {
  return {
    type: "GOLD_CHANGED",
    actorId: playerId,
    payload: { currencyId: goldId, delta, reason: "AI 提议奖励" },
    reason: "AI 提议",
    importance: "B",
  };
}

describe("GameRuntime.submitProposals AI 提议落地", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = buildGrayHarborWorld();
    runtime = await startTemplateWorld(world);
    playerId = runtime.getPlayer()!.id;
    goldId = world.currencies[0].id;
    potionId = world.items.find((i) => i.name === "治疗药水")!.id;
  });

  it("落地成功：turnCount 不变（核心）、seq 连续、事件归属 ai_proposal 批次", async () => {
    await runtime.submit({
      type: "move",
      actorId: playerId,
      parameters: { toLocationId: world.locations[1].id },
      turnId: "turn-1",
    });
    const turnCountBefore = runtime.getState().turnCount;
    const seqBefore = runtime.getState().lastEventSeq;

    const result = await runtime.submitProposals({
      actionId: "ai-prop-turn-1",
      turnId: "turn-1",
      events: [talkEvent(), goldEvent(5)],
    });

    expect(result.committed).toBe(true);
    expect(result.duplicate).toBe(false);
    // 核心断言：AI 提议落地与玩家回合同 turnId，但不推进回合数
    expect(runtime.getState().turnCount).toBe(turnCountBefore);
    // seq 连续分配（含派生事件）
    const seqs = result.events.map((e) => e.seq);
    expect(seqs).toEqual(seqs.map((_, i) => seqBefore + i + 1));
    expect(runtime.getState().lastEventSeq).toBe(seqBefore + result.events.length);
    // 事件归属提议批次（伪行动：独立 GameAction，source = ai_proposal）
    for (const e of result.events) expect(e.sourceActionId).toBe("ai-prop-turn-1");
    // 落地生效（权威状态确实推进）
    expect(runtime.getPlayer()!.currencies[goldId]).toBe(5);
  });

  it("幂等：同 actionId 二次提交 = duplicate，事件数不变（含跨会话）", async () => {
    const first = await runtime.submitProposals({
      actionId: "ai-prop-turn-1",
      turnId: "turn-1",
      events: [talkEvent(), goldEvent(5)],
    });
    const turnCountBefore = runtime.getState().turnCount;
    const store = new EventStore(world.id, runtime.timelineId);
    const eventsBefore = (await store.loadAll()).length;

    const second = await runtime.submitProposals({
      actionId: "ai-prop-turn-1",
      turnId: "turn-1",
      events: [talkEvent(), goldEvent(5)],
    });
    expect(second.duplicate).toBe(true);
    expect(second.events.length).toBe(first.events.length);
    expect((await store.loadAll()).length).toBe(eventsBefore);
    expect(runtime.getState().turnCount).toBe(turnCountBefore);

    // 跨会话：新 runtime 从日志重建后同 actionId 仍为 duplicate（持久层幂等）
    const reloaded = (await GameRuntime.load(world.id, runtime.timelineId))!;
    const third = await reloaded.submitProposals({
      actionId: "ai-prop-turn-1",
      turnId: "turn-1",
      events: [talkEvent(), goldEvent(5)],
    });
    expect(third.duplicate).toBe(true);
    expect((await store.loadAll()).length).toBe(eventsBefore);
    expect(reloaded.getState().turnCount).toBe(turnCountBefore);
  });

  it("schema 失败：整批拒绝，getState() 与 lastEventSeq 不变、事件日志无新事件", async () => {
    const store = new EventStore(world.id, runtime.timelineId);
    const stateBefore = runtime.serialize();
    const seqBefore = runtime.getState().lastEventSeq;
    const eventsBefore = (await store.loadAll()).length;

    // 载荷类型非法（delta 不是数字）
    await expect(
      runtime.submitProposals({
        actionId: "ai-prop-bad-payload",
        turnId: "turn-1",
        events: [
          talkEvent(),
          {
            type: "GOLD_CHANGED",
            actorId: playerId,
            payload: { currencyId: goldId, delta: "十" },
            reason: "AI 提议",
            importance: "B",
          },
        ],
      }),
    ).rejects.toThrow(ActionRejectedError);

    // 未登记事件类型
    await expect(
      runtime.submitProposals({
        actionId: "ai-prop-bad-type",
        turnId: "turn-1",
        events: [{ type: "NOT_A_REGISTERED_EVENT", payload: {}, reason: "AI 提议", importance: "C" }],
      }),
    ).rejects.toThrow(ActionRejectedError);

    expect(runtime.getState().lastEventSeq).toBe(seqBefore);
    expect(runtime.serialize()).toEqual(stateBefore);
    expect((await store.loadAll()).length).toBe(eventsBefore);
  });

  it("归约失败：逐条剔除失败项，同批合法事件照常落地（P2-6）", async () => {
    const store = new EventStore(world.id, runtime.timelineId);
    const seqBefore = runtime.getState().lastEventSeq;
    const eventsBefore = (await store.loadAll()).length;

    // 玩家没有治疗药水 → ITEM_REMOVED 归约抛「物品数量不足」；CHARACTER_TALKED 仍应落地
    const result = await runtime.submitProposals({
      actionId: "ai-prop-reduce-fail",
      turnId: "turn-1",
      events: [
        talkEvent(),
        {
          type: "ITEM_REMOVED",
          actorId: playerId,
          payload: { itemId: potionId, quantity: 1 },
          reason: "AI 提议没收药水",
          importance: "A",
        },
      ],
    });

    expect(result.committed).toBe(true);
    expect(result.events.map((e) => e.type)).toContain("CHARACTER_TALKED");
    expect(result.events.map((e) => e.type)).not.toContain("ITEM_REMOVED");
    // 被剔除的提议对调用方可见（store 据此给出显式提示）
    expect(result.stateDiff.droppedProposals).toEqual([
      { type: "ITEM_REMOVED", reason: expect.stringMatching(/数量不足/) as unknown as string },
    ]);
    // 合法事件落地：日志前进（除该事件外还可能有派生事件）
    expect(runtime.getState().lastEventSeq).toBeGreaterThan(seqBefore);
    expect((await store.loadAll()).length).toBeGreaterThan(eventsBefore);
    expect((await store.loadAll()).some((e) => e.type === "ITEM_REMOVED")).toBe(false);
    // 幂等：重试同一 actionId = duplicate no-op（不会重复落地）
    const retry = await runtime.submitProposals({
      actionId: "ai-prop-reduce-fail",
      turnId: "turn-1",
      events: [talkEvent()],
    });
    expect(retry.duplicate).toBe(true);
  });

  it("归约失败且整批全灭：不写空批次，整批忽略（P2-6）", async () => {
    const seqBefore = runtime.getState().lastEventSeq;
    await expect(
      runtime.submitProposals({
        actionId: "ai-prop-all-fail",
        turnId: "turn-1",
        events: [
          {
            type: "ITEM_REMOVED",
            actorId: playerId,
            payload: { itemId: potionId, quantity: 1 },
            reason: "AI 提议没收药水",
            importance: "A",
          },
        ],
      }),
    ).rejects.toThrow(/归约阶段失败/);
    expect(runtime.getState().lastEventSeq).toBe(seqBefore);
  });

  it("transaction.commit 写失败：事务回滚 + swapState 回退到提交前引用", async () => {
    const store = new EventStore(world.id, runtime.timelineId);
    const stateBefore = runtime.serialize();
    const seqBefore = runtime.getState().lastEventSeq;
    const eventsBefore = (await store.loadAll()).length;

    const spy = vi
      .spyOn(TransactionEngine.prototype, "commit")
      .mockRejectedValueOnce(new Error("模拟磁盘写入失败"));
    try {
      await expect(
        runtime.submitProposals({ actionId: "ai-prop-commit-fail", turnId: "turn-1", events: [talkEvent()] }),
      ).rejects.toThrow(/模拟磁盘写入失败/);
    } finally {
      spy.mockRestore();
    }

    // swapState 回退：内存状态回到提交前（不落后于持久层），事件日志无新事件
    expect(runtime.getState().lastEventSeq).toBe(seqBefore);
    expect(runtime.serialize()).toEqual(stateBefore);
    expect((await store.loadAll()).length).toBe(eventsBefore);
    // 回退后运行时仍可正常继续落地
    const ok = await runtime.submitProposals({
      actionId: "ai-prop-after-fail",
      turnId: "turn-1",
      events: [talkEvent()],
    });
    expect(ok.committed).toBe(true);
  });

  it("deriveAll 不收敛：提议路径整批拒绝（ruleset_conflict），玩家路径显式告警并同点截断", async () => {
    const store = new EventStore(world.id, runtime.timelineId);
    const stateBefore = runtime.serialize();
    const eventsBefore = (await store.loadAll()).length;
    weeklyControl.bomb = true;
    try {
      // 提议路径：派生风暴不得写入不可变日志 → 整批拒绝
      const failure = await runtime
        .submitProposals({ actionId: "ai-prop-storm", turnId: "turn-1", events: [talkEvent()] })
        .then(() => null)
        .catch((e: unknown) => e as ActionRejectedError);
      expect(failure).toBeInstanceOf(ActionRejectedError);
      expect((failure as ActionRejectedError).reason).toBe("ruleset_conflict");
      expect((failure as ActionRejectedError).message).toMatch(/不收敛/);
      expect(runtime.serialize()).toEqual(stateBefore);
      expect((await store.loadAll()).length).toBe(eventsBefore);

      // 玩家路径（P1-5）：提交成功但派生在轮次上界停止，并显式告警
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let committed: Awaited<ReturnType<typeof runtime.submit>>;
      try {
        committed = await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 1 } });
      } finally {
        warn.mockRestore();
      }
      expect(committed.committed).toBe(true);
      // 上界内每轮各落一条派生事件（5 轮），其后的派生被丢弃而非留在内存里
      const stormEvents = committed.events.filter((e) => e.type === "CHARACTER_TALKED" && e.payload.topic === "派生风暴");
      expect(stormEvents.length).toBe(5);
      // 内存状态与「从事件日志重建的状态」一致：截断点两侧没有分叉
      // （位置运行时状态的 id 每次实例化随机，不参与比对；比较权威字段）
      const reloaded = await GameRuntime.load(world.id, runtime.timelineId);
      expect(reloaded).not.toBeNull();
      const memory = runtime.getState();
      const replayed = reloaded!.getState();
      expect(replayed.turnCount).toBe(memory.turnCount);
      expect(replayed.lastEventSeq).toBe(memory.lastEventSeq);
      expect(replayed.worldTime).toBe(memory.worldTime);
      expect(replayed.characters.size).toBe(memory.characters.size);
      expect(replayed.itemInstances.size).toBe(memory.itemInstances.size);
      expect([...replayed.quests.values()].map((q) => q.status)).toEqual(
        [...memory.quests.values()].map((q) => q.status),
      );
    } finally {
      weeklyControl.bomb = false;
    }
  });
});
