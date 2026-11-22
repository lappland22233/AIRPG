import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useAiConfigStore } from "@/app/stores/ai-config";
import { useGameStore } from "@/app/stores/game";
import { aiProposalsRepository } from "@/db/repositories/ai-proposals-repository";
import { eventsRepository } from "@/db/repositories/events-repository";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { aiService } from "@/modules/ai/ai-service";
import { createBranch, rollbackTimeline } from "@/modules/save/timeline-manager";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

describe("动作提交与叙事会话", () => {
  beforeEach(async () => {
    await resetDatabase();
    setActivePinia(createPinia());
  });
  afterEach(() => vi.restoreAllMocks());

  it("提议维护及叙事写入失败后，行动成功且可只补写叙事", async () => {
    const world = testWorld();
    const runtime = await startTemplateWorld(world);
    const game = useGameStore();
    await game.ensureGame(world.id);
    const before = game.entries.length;
    vi.spyOn(aiProposalsRepository, "markStaleBeforeTurn").mockRejectedValueOnce(new Error("提议写入失败"));
    const put = vi.spyOn(narrativeHistoryRepository, "put").mockRejectedValueOnce(new Error("叙事写入失败"));

    const result = await game.submitAction("rest", { hours: 1 });
    expect(result.ok).toBe(true);
    expect(game.lastError).toMatch(/行动已结算.*叙事写入失败/);
    expect(game.turnCount).toBe(1);
    expect(game.entries).toHaveLength(before);
    expect(game.canRetryNarration).toBe(true);
    const events = await eventsRepository.byTimeline(runtime.timelineId);
    const failedEntry = put.mock.calls[0][0];

    await game.retryNarration();

    expect(game.turnCount).toBe(1);
    expect(await eventsRepository.byTimeline(runtime.timelineId)).toEqual(events);
    expect(game.entries).toHaveLength(before + 1);
    expect(game.entries.at(-1)).toMatchObject({ id: failedEntry.id, turnId: failedEntry.turnId, eventIds: failedEntry.eventIds });
  });

  it("重试只替换原回合条目，保留确认提议记录，写失败也保留原叙事", async () => {
    const world = testWorld();
    const runtime = await startTemplateWorld(world);
    const game = useGameStore();
    await game.ensureGame(world.id);
    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
    const actionEntry = game.entries.at(-1)!;
    const playerId = game.player!.id;
    const currencyId = world.currencies[0].id;
    await aiProposalsRepository.put({
      id: "confirm-reward",
      worldId: world.id,
      timelineId: runtime.timelineId,
      turnId: actionEntry.turnId,
      batchActionId: "audit",
      index: 0,
      event: {
        type: "GOLD_CHANGED", actorId: playerId, targetIds: [],
        payload: { currencyId, delta: 1, reason: "测试奖励" }, reason: "测试奖励", importance: "B",
      },
      tier: "confirm", confirmPrompt: "测试确认", status: "pending", createdAt: Date.now(),
    });
    expect((await game.confirmProposal("confirm-reward")).ok).toBe(true);
    const confirmation = game.entries.at(-1)!;
    expect(confirmation.id).not.toBe(actionEntry.id);
    const stored = await narrativeHistoryRepository.byTimeline(runtime.timelineId);
    const events = await eventsRepository.byTimeline(runtime.timelineId);
    const put = vi.spyOn(narrativeHistoryRepository, "put").mockRejectedValueOnce(new Error("替换失败"));

    await game.retryNarration();
    expect(await narrativeHistoryRepository.byTimeline(runtime.timelineId)).toEqual(stored);
    expect(game.entries.at(-1)).toEqual(confirmation);

    await game.retryNarration();
    expect(put.mock.calls[1][0]).toMatchObject({ id: actionEntry.id, seq: actionEntry.seq, eventIds: actionEntry.eventIds });
    expect(game.entries.at(-1)).toEqual(confirmation);
    expect(game.entries.map((entry) => entry.id)).toEqual(stored.map((entry) => entry.id));
    expect(await eventsRepository.byTimeline(runtime.timelineId)).toEqual(events);
  });

  it.each(["world", "branch"] as const)("切换 %s 后重试不会改写已加载的历史", async (destination) => {
    const world = testWorld();
    const runtime = await startTemplateWorld(world);
    const game = useGameStore();
    await game.ensureGame(world.id);
    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
    const sourceEntries = await narrativeHistoryRepository.byTimeline(runtime.timelineId);
    if (destination === "world") {
      const other = testWorld();
      await startTemplateWorld(other);
      await game.ensureGame(other.id);
    } else {
      const branch = await createBranch(world.id, runtime.timelineId, game.lastEventSeq, { label: "测试分支" });
      await game.ensureGame(world.id, branch.id);
    }
    expect(game.timelineId).not.toBe(runtime.timelineId);
    expect(game.canRetryNarration).toBe(false);
    const targetTimeline = game.timelineId!;
    const targetEntries = await narrativeHistoryRepository.byTimeline(targetTimeline);

    await game.retryNarration();
    expect(await narrativeHistoryRepository.byTimeline(targetTimeline)).toEqual(targetEntries);
    expect(await narrativeHistoryRepository.byTimeline(runtime.timelineId)).toEqual(sourceEntries);

    expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
    const targetAction = game.entries.at(-1)!;
    await game.retryNarration();
    expect(game.entries.at(-1)).toMatchObject({ id: targetAction.id, timelineId: targetTimeline, eventIds: targetAction.eventIds });
    expect(await narrativeHistoryRepository.byTimeline(runtime.timelineId)).toEqual(sourceEntries);
  });

  it("切换游戏会中止旧叙事，旧回调不会覆盖新会话预览和结算状态", async () => {
    const first = testWorld();
    const second = testWorld();
    const firstRuntime = await startTemplateWorld(first);
    await startTemplateWorld(second);
    const aiConfig = useAiConfigStore();
    await aiConfig.saveConfig(aiConfig.createDraft(first.id), "test-key");
    await aiConfig.saveConfig(aiConfig.createDraft(second.id), "test-key");
    const pending: Array<{ args: Parameters<typeof aiService.generate>[0]; finish: () => void }> = [];
    vi.spyOn(aiService, "generate").mockImplementation((args) => new Promise((_resolve, reject) => {
      pending.push({ args, finish: () => reject(new DOMException("模拟停止", "AbortError")) });
    }));
    const game = useGameStore();
    await game.ensureGame(first.id);
    const original = await narrativeHistoryRepository.byTimeline(firstRuntime.timelineId);

    const oldAction = game.submitAction("rest", { hours: 1 });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await game.ensureGame(second.id);
    expect(pending[0].args.signal?.aborted).toBe(true);
    const newAction = game.submitAction("rest", { hours: 1 });
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    pending[1].args.onDelta?.("新的预览");
    pending[0].args.onDelta?.("过期的预览");
    pending[0].finish();

    expect((await oldAction).ok).toBe(true);
    expect(game.worldId).toBe(second.id);
    expect(game.submitting).toBe(true);
    expect(game.generating).toBe(true);
    expect(game.generationPreview?.narration).toBe("新的预览");
    expect(await narrativeHistoryRepository.byTimeline(firstRuntime.timelineId)).toEqual(original);
    expect((await eventsRepository.byTimeline(firstRuntime.timelineId)).filter((event) => event.type === "CHARACTER_ACTION_COMPLETED")).toHaveLength(1);

    pending[1].finish();
    expect((await newAction).ok).toBe(true);
    expect(game.submitting).toBe(false);
    expect(game.entries.at(-1)?.worldId).toBe(second.id);
  });

  it("另一运行时回档后，迟到的本地叙事写入不能复活", async () => {
    const world = testWorld();
    const runtime = await startTemplateWorld(world);
    const config = useAiConfigStore();
    await config.saveConfig(config.createDraft(world.id), "test-key");
    let finish!: () => void;
    const generate = vi.spyOn(aiService, "generate").mockImplementation(() => new Promise((_resolve, reject) => {
      finish = () => reject(new DOMException("模拟生成结束", "AbortError"));
    }));
    const game = useGameStore();
    await game.ensureGame(world.id);
    const before = game.lastEventSeq;
    const original = await narrativeHistoryRepository.byTimeline(runtime.timelineId);

    const action = game.submitAction("rest", { hours: 1 });
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(1));
    await rollbackTimeline(world.id, runtime.timelineId, before);
    finish();

    expect((await action).ok).toBe(true);
    expect(game.lastError).toMatch(/叙事未能保存.*本地数据库写入冲突/);
    expect(await narrativeHistoryRepository.byTimeline(runtime.timelineId)).toEqual(original);
    expect((await eventsRepository.byTimeline(runtime.timelineId)).at(-1)?.seq).toBe(before);
  });

  it("后进入的世界不会被先发后到的加载覆盖", async () => {
    const first = testWorld();
    const second = testWorld();
    await startTemplateWorld(first);
    await startTemplateWorld(second);
    const game = useGameStore();
    const get = worldsRepository.get.bind(worldsRepository);
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => { resume = resolve; });
    vi.spyOn(worldsRepository, "get").mockImplementation(async (id) => {
      if (id === first.id) await pause;
      return get(id);
    });

    const slow = game.ensureGame(first.id);
    await game.ensureGame(second.id);
    resume();
    await slow;

    expect(game.worldId).toBe(second.id);
    expect(game.isReady).toBe(true);
    expect(game.loading).toBe(false);
    expect(game.error).toBeNull();
  });
});
