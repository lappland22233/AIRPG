/**
 * 教程进度 Store：新手引导的分步进度，属**本地偏好**而非世界事实。
 *
 * 故意不进 GameState / 不进存档：教程是「教玩家用界面」的一次性引导，
 * 不应参与事件溯源、回档与存档导入导出。持久化到 localStorage，
 * 键名约定 `worldloom:tutorial:<worldId>`（与 settings 的 `worldloom:theme` 同风格）。
 */

import { defineStore } from "pinia";
import { computed, ref } from "vue";
import { matchTutorialCompletion } from "@/modules/guidance/goal-guidance";
import type { GameEvent } from "@/types/events";
import type { QuestState } from "@/types/quests";
import type { TutorialStep } from "@/types/world";

export interface TutorialProgress {
  worldId: string;
  /** 已完成步骤 ID（有序） */
  completedStepIds: string[];
  /** 当前待完成步骤 ID；null = 全部完成或从未开始 */
  currentStepId: string | null;
  /** 玩家主动跳过（此后永不显示） */
  skipped: boolean;
  updatedAt: number;
}

const STORAGE_PREFIX = "worldloom:tutorial:";

function storageKey(worldId: string): string {
  return STORAGE_PREFIX + worldId;
}

function readProgress(worldId: string): TutorialProgress | null {
  try {
    const raw = localStorage.getItem(storageKey(worldId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TutorialProgress;
    if (!parsed || typeof parsed !== "object" || typeof parsed.skipped !== "boolean") return null;
    return {
      worldId,
      completedStepIds: Array.isArray(parsed.completedStepIds) ? parsed.completedStepIds : [],
      currentStepId: typeof parsed.currentStepId === "string" ? parsed.currentStepId : null,
      skipped: parsed.skipped,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeProgress(p: TutorialProgress): void {
  try {
    localStorage.setItem(storageKey(p.worldId), JSON.stringify(p));
  } catch {
    // localStorage 不可用（隐私模式/配额满）时静默降级为「仅本次会话有效」
  }
}

export const useTutorialStore = defineStore("tutorial", () => {
  const progress = ref<TutorialProgress | null>(null);

  /** 无进度记录时默认视为已跳过：保证「不打扰」是缺省行为 */
  const skipped = computed(() => progress.value?.skipped ?? true);
  const currentStepId = computed(() => progress.value?.currentStepId ?? null);
  const completedStepIds = computed(() => progress.value?.completedStepIds ?? []);

  /** 取当前步骤在给定步骤表中的下标；不在表中或已完成全部时返回 -1 */
  function currentStepIndex(steps: TutorialStep[]): number {
    const id = progress.value?.currentStepId;
    if (!id) return -1;
    return steps.findIndex((s) => s.id === id);
  }

  /**
   * 载入进度。
   * - 无步骤 → 视为无教程
   * - 有记录 → 沿用（步骤表变短时视为全部完成）
   * - 无记录且 `turnCount > 0`（老存档）→ 直接视为已跳过，不打扰老玩家
   * - 无记录且 `turnCount === 0`（新游戏）→ 从第 1 步开始
   */
  function load(worldId: string, steps: TutorialStep[], turnCount: number): void {
    if (!steps || steps.length === 0) {
      progress.value = null;
      return;
    }
    const existing = readProgress(worldId);
    if (existing) {
      const allDone = steps.every((s) => existing.completedStepIds.includes(s.id));
      progress.value = allDone ? { ...existing, currentStepId: null, skipped: true } : existing;
      writeProgress(progress.value);
      return;
    }
    const now = Date.now();
    progress.value =
      turnCount > 0
        ? { worldId, completedStepIds: [], currentStepId: null, skipped: true, updatedAt: now }
        : { worldId, completedStepIds: [], currentStepId: steps[0].id, skipped: false, updatedAt: now };
    writeProgress(progress.value);
  }

  function markCompleted(worldId: string, stepId: string, steps: TutorialStep[]): void {
    const p = progress.value;
    if (!p) return;
    const completed = p.completedStepIds.includes(stepId) ? p.completedStepIds : [...p.completedStepIds, stepId];
    const nextStep = steps.find((s) => !completed.includes(s.id));
    progress.value = {
      ...p,
      worldId,
      completedStepIds: completed,
      currentStepId: nextStep?.id ?? null,
      skipped: nextStep ? p.skipped : true,
      updatedAt: Date.now(),
    };
    writeProgress(progress.value);
  }

  /** 玩家提交行动后推进：同一批事件可一次吞掉多步（上限 steps.length 防死循环） */
  function onCommitted(worldId: string, events: GameEvent[], quests: QuestState[], steps: TutorialStep[]): void {
    const p = progress.value;
    if (!p || p.skipped || !p.currentStepId || steps.length === 0) return;
    for (let guard = 0; guard < steps.length; guard += 1) {
      const step = steps.find((s) => s.id === progress.value?.currentStepId);
      if (!step) return;
      if (!matchTutorialCompletion(step.completeWhen, events, quests)) return;
      markCompleted(worldId, step.id, steps);
    }
  }

  /** 手动「下一步」：视为已掌握当前步骤，直接前进（manual 步骤只能这样完成） */
  function next(worldId: string, steps: TutorialStep[]): void {
    const p = progress.value;
    if (!p || p.skipped || !p.currentStepId) return;
    const step = steps.find((s) => s.id === p.currentStepId);
    if (step) markCompleted(worldId, step.id, steps);
  }

  /** 手动「上一步」：仅回看，不撤销已完成记录 */
  function prev(worldId: string, steps: TutorialStep[]): void {
    const p = progress.value;
    if (!p || !p.currentStepId) return;
    const idx = currentStepIndex(steps);
    if (idx <= 0) return;
    progress.value = { ...p, worldId, currentStepId: steps[idx - 1].id, updatedAt: Date.now() };
    writeProgress(progress.value);
  }

  function skip(worldId: string): void {
    const base = progress.value ?? {
      worldId,
      completedStepIds: [],
      currentStepId: null,
      skipped: false,
      updatedAt: Date.now(),
    };
    progress.value = { ...base, worldId, currentStepId: null, skipped: true, updatedAt: Date.now() };
    writeProgress(progress.value);
  }

  /** 清进度（设置页/测试用） */
  function reset(worldId: string): void {
    try {
      localStorage.removeItem(storageKey(worldId));
    } catch {
      /* 忽略 */
    }
    progress.value = null;
  }

  return {
    progress,
    skipped,
    currentStepId,
    completedStepIds,
    currentStepIndex,
    load,
    onCommitted,
    next,
    prev,
    skip,
    reset,
  };
});
