// @vitest-environment happy-dom
/**
 * 教程进度 store：事件自动推进、批量推进、跳过持久化、老存档不打扰、localStorage 容错。
 * 教程进度属本地偏好（localStorage），不进 GameState、不进存档。
 */

import { createPinia, setActivePinia } from "pinia";
import { beforeEach, describe, expect, it } from "vitest";
import { useTutorialStore } from "@/app/stores/tutorial";
import type { GameEvent } from "@/types/events";
import type { QuestState } from "@/types/quests";
import type { TutorialStep } from "@/types/world";

const STEPS: TutorialStep[] = [
  {
    id: "s-accept",
    title: "接下第一份委托",
    text: "先接一份任务。",
    highlight: "action-panel",
    completeWhen: { kind: "questAccepted" },
  },
  {
    id: "s-visit-dock",
    title: "前往港口码头",
    text: "去码头看看。",
    highlight: "suggested-actions",
    completeWhen: { kind: "event", eventType: "PLAYER_MOVED", targetId: "loc-dock" },
  },
  {
    id: "s-log",
    title: "查看任务日志",
    text: "翻看任务日志。",
    highlight: "quest-link",
    completeWhen: { kind: "manual" },
  },
];

function event(type: string, payload: Record<string, unknown> = {}): GameEvent {
  return {
    id: `e-${type}`,
    type,
    payload,
    actorId: "player",
    targetIds: [],
    turnId: "t1",
    seq: 1,
    occurredAt: 0,
    sourceActionId: "a1",
    importance: "B",
  } as unknown as GameEvent;
}

describe("教程进度 store", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    localStorage.clear();
  });

  it("新游戏（turnCount = 0）从第 1 步开始且未跳过", () => {
    const store = useTutorialStore();
    store.load("w1", STEPS, 0);
    expect(store.skipped).toBe(false);
    expect(store.currentStepId).toBe("s-accept");
    expect(store.currentStepIndex(STEPS)).toBe(0);
  });

  it("老存档（turnCount > 0）无记录时自动视为已跳过，不打扰老玩家", () => {
    const store = useTutorialStore();
    store.load("w2", STEPS, 42);
    expect(store.skipped).toBe(true);
    expect(store.currentStepId).toBeNull();
    // 后续提交行动也不应推进
    store.onCommitted("w2", [event("QUEST_ACCEPTED", { questId: "q1" })], [], STEPS);
    expect(store.currentStepId).toBeNull();
  });

  it("无教程步骤的世界不产生进度", () => {
    const store = useTutorialStore();
    store.load("w3", [], 0);
    expect(store.skipped).toBe(true);
    expect(store.currentStepId).toBeNull();
  });

  it("命中完成条件自动推进；不匹配时不动", () => {
    const store = useTutorialStore();
    store.load("w4", STEPS, 0);

    // 移动事件不满足第 1 步（questAccepted），不推进
    store.onCommitted("w4", [event("PLAYER_MOVED", { toLocationId: "loc-dock" })], [], STEPS);
    expect(store.currentStepIndex(STEPS)).toBe(0);

    // 接受任务 → 推进到第 2 步
    store.onCommitted("w4", [event("QUEST_ACCEPTED", { questId: "q1" })], [], STEPS);
    expect(store.currentStepId).toBe("s-visit-dock");
    expect(store.completedStepIds).toContain("s-accept");
  });

  it("同一批事件可一次吞掉多步", () => {
    const store = useTutorialStore();
    store.load("w5", STEPS, 0);
    store.onCommitted(
      "w5",
      [event("QUEST_ACCEPTED", { questId: "q1" }), event("PLAYER_MOVED", { toLocationId: "loc-dock" })],
      [],
      STEPS,
    );
    // 前两步都被同一批事件满足，只剩 manual 的第 3 步
    expect(store.currentStepId).toBe("s-log");
    expect(store.completedStepIds).toEqual(["s-accept", "s-visit-dock"]);
  });

  it("manual 步骤只能靠「下一步」手动完成", () => {
    const store = useTutorialStore();
    store.load("w6", STEPS, 0);
    store.onCommitted("w6", [event("QUEST_ACCEPTED")], [], STEPS);
    store.onCommitted("w6", [event("PLAYER_MOVED", { toLocationId: "loc-dock" })], [], STEPS);
    expect(store.currentStepId).toBe("s-log");

    // 任何事件都推不动 manual
    store.onCommitted("w6", [event("PLAYER_MOVED", { toLocationId: "loc-dock" })], [], STEPS);
    expect(store.currentStepId).toBe("s-log");

    store.next("w6", STEPS);
    expect(store.currentStepId).toBeNull();
    expect(store.skipped).toBe(true); // 全部完成即收起
  });

  it("跳过后永久不再出现（含重新 load）", () => {
    const store = useTutorialStore();
    store.load("w7", STEPS, 0);
    store.skip("w7");
    expect(store.skipped).toBe(true);
    expect(store.currentStepId).toBeNull();

    store.onCommitted("w7", [event("QUEST_ACCEPTED")], [], STEPS);
    expect(store.currentStepId).toBeNull();

    // 模拟刷新：换一个 store 实例重新 load，进度从 localStorage 恢复
    setActivePinia(createPinia());
    const reloaded = useTutorialStore();
    reloaded.load("w7", STEPS, 0);
    expect(reloaded.skipped).toBe(true);
    expect(reloaded.currentStepId).toBeNull();
  });

  it("跨会话保持进度（localStorage 持久化）", () => {
    const store = useTutorialStore();
    store.load("w8", STEPS, 0);
    store.onCommitted("w8", [event("QUEST_ACCEPTED")], [], STEPS);
    expect(store.currentStepId).toBe("s-visit-dock");

    setActivePinia(createPinia());
    const reloaded = useTutorialStore();
    reloaded.load("w8", STEPS, 5);
    expect(reloaded.currentStepId).toBe("s-visit-dock");
    expect(reloaded.completedStepIds).toEqual(["s-accept"]);
    expect(reloaded.skipped).toBe(false);
  });

  it("步骤表变短时视为全部完成并收起", () => {
    const store = useTutorialStore();
    store.load("w9", STEPS, 0);
    store.onCommitted("w9", [event("QUEST_ACCEPTED")], [], STEPS);
    store.onCommitted("w9", [event("PLAYER_MOVED", { toLocationId: "loc-dock" })], [], STEPS);
    store.next("w9", STEPS);

    setActivePinia(createPinia());
    const reloaded = useTutorialStore();
    reloaded.load("w9", STEPS.slice(0, 2), 0);
    expect(reloaded.currentStepId).toBeNull();
    expect(reloaded.skipped).toBe(true);
  });

  it("localStorage 内容损坏时降级为「无记录」而不抛错", () => {
    localStorage.setItem("worldloom:tutorial:w10", "{ 不是合法 JSON");
    const store = useTutorialStore();
    expect(() => store.load("w10", STEPS, 0)).not.toThrow();
    expect(store.currentStepId).toBe("s-accept");
    expect(store.skipped).toBe(false);
  });

  it("reset 清除进度", () => {
    const store = useTutorialStore();
    store.load("w11", STEPS, 0);
    store.onCommitted("w11", [event("QUEST_ACCEPTED")], [], STEPS);
    store.reset("w11");
    expect(store.progress).toBeNull();
    expect(localStorage.getItem("worldloom:tutorial:w11")).toBeNull();
  });

  it("objectiveCompleted 步骤按任务状态判定", () => {
    const step: TutorialStep = {
      id: "s-obj",
      title: "t",
      text: "t",
      highlight: "none",
      completeWhen: { kind: "objectiveCompleted", questId: "q1", objectiveId: "o1" },
    };
    const quests = [
      {
        id: "q1",
        definitionId: "q1",
        objectives: [{ objectiveId: "o1", description: "", type: "reach", required: 1, current: 1, completed: true }],
      } as unknown as QuestState,
    ];
    const store = useTutorialStore();
    store.load("w12", [step], 0);
    store.onCommitted("w12", [event("WORLD_TIME_ADVANCED")], quests, [step]);
    expect(store.currentStepId).toBeNull();
  });
});
