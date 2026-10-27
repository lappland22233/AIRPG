/**
 * 目标指示推导层（纯函数）：从权威状态派生「当前目标」GuidanceGoal。
 *
 * 本层只读输入、无副作用、不写回 store；UI 只消费推导结果。
 * 关键约定（契约陷阱）：
 * - `QuestState.objectives` 是扁平合并表（不带阶段归属），取「当前阶段目标」必须回查
 *   `QuestDefinition.stages[quest.stage]`，按 `objectiveId` 对齐后取扁平表里的 `ObjectiveProgress`。
 * - 周任务定义不在 `world.quests` 里，查定义统一走 `questDefinitionOf`
 *   （`world.quests.find(...) ?? quest.weeklyDefinition`），目标与推荐行动两处共用。
 * - `hidden` 类型任务永不进入指引。
 */

import type {
  CharacterState,
  EntityId,
  GameEvent,
  GuidanceGoal,
  LocationRuntime,
  ObjectiveProgress,
  QuestDefinition,
  QuestStageDefinition,
  QuestState,
  QuestType,
  TutorialCompletion,
  WorldDefinition,
} from "@/types";
import { formatQuestDeadline } from "./quest-deadline";

/** 目标推导输入：只含推导所需的只读数据（与 store 的对应 getter 一一对应），便于单测直构内存对象 */
export interface GoalGuidanceInput {
  /** 世界定义（任务定义、地点名册、结局） */
  world: WorldDefinition;
  /** 全部任务状态 */
  quests: QuestState[];
  /** 玩家角色（缺失时按「无当前位置」处理） */
  player: CharacterState | null;
  /** 当前地点的存活 NPC（同 store 的 `npcsHere` getter） */
  npcsHere: CharacterState[];
  /** 当前可直达的相邻地点 id（同 store 的 `reachableLocations` 映射） */
  reachableLocationIds: EntityId[];
  /** 已触发结局 id（未触发为 null） */
  endingId: EntityId | null;
  /** 全部角色（解析目标 NPC 名称/归属） */
  characters: CharacterState[];
  /** 地点运行时表（同 store 的 `locations` getter，供 UI 组装同一份输入快照） */
  locations: LocationRuntime[];
  /** 当前计数玩家回合；旧调用方未提供时不显示时限。 */
  turnCount?: number;
}

/** 任务类型排序权重：主线 > 周任务 > 支线 > 隐藏（数值小排前） */
const QUEST_TYPE_RANK: Record<QuestType, number> = {
  main: 0,
  weekly: 1,
  side: 2,
  hidden: 3,
};

/** 顶栏 chip 摘要最大字数，超长截断并补省略号 */
const SUMMARY_MAX = 20;

/**
 * 查任务定义（目标与推荐行动两处共用）。
 * 周任务不在 `world.quests` 中，须回退到任务自带的 `weeklyDefinition` 快照。
 */
export function questDefinitionOf(
  world: WorldDefinition,
  quest: QuestState,
): QuestDefinition | undefined {
  return world.quests.find((q) => q.id === quest.definitionId) ?? quest.weeklyDefinition;
}

/** 取当前阶段的定义（优先按 stageIndex 对齐，退化为数组下标） */
function currentStageDefinition(
  quest: QuestState,
  def: QuestDefinition | undefined,
): QuestStageDefinition | undefined {
  if (!def) return undefined;
  return def.stages.find((s) => s.stageIndex === quest.stage) ?? def.stages[quest.stage];
}

/**
 * 取「当前阶段」的目标进度列表（按阶段定义顺序）。
 *
 * `QuestState.objectives` 是扁平合并表，不带阶段归属，必须回查
 * `QuestDefinition.stages[quest.stage]`，按 `objectiveId` 对齐后取扁平表中的进度；
 * 阶段定义里存在但扁平表缺失的目标不返回（进度事实以扁平表为准）。
 */
export function questStageObjectives(
  quest: QuestState,
  def: QuestDefinition | undefined,
): ObjectiveProgress[] {
  const stageDef = currentStageDefinition(quest, def);
  if (!stageDef) return [];
  const merged = new Map(quest.objectives.map((o) => [o.objectiveId, o]));
  const result: ObjectiveProgress[] = [];
  for (const od of stageDef.objectives) {
    const progress = merged.get(od.objectiveId);
    if (progress) result.push(progress);
  }
  return result;
}

/**
 * 任务列表展示排序：typeRank（main=0，weekly=1，side=2，hidden=3）升序，
 * 同类型按 `updatedAt` 降序（最近更新在前）。返回新数组，不改动入参。
 */
export function sortQuestsForDisplay(quests: QuestState[]): QuestState[] {
  return [...quests].sort((a, b) => {
    const byType = QUEST_TYPE_RANK[a.type] - QUEST_TYPE_RANK[b.type];
    if (byType !== 0) return byType;
    return b.updatedAt - a.updatedAt;
  });
}

/** 摘要截断：控制在 20 字内，超长截断加「…」 */
function clampSummary(text: string): string {
  return text.length <= SUMMARY_MAX ? text : `${text.slice(0, SUMMARY_MAX - 1)}…`;
}

/** detail = stageTitle + objective.description + (current/required) */
function composeDetail(stageTitle: string, objective: ObjectiveProgress): string {
  const head = [stageTitle, objective.description].filter(Boolean).join("：");
  return `${head} (${objective.current}/${objective.required})`;
}

/** 解析角色显示名（运行时角色优先，世界 NPC 名册兜底） */
function characterNameOf(input: GoalGuidanceInput, id: EntityId): string | null {
  return (
    input.characters.find((c) => c.id === id)?.name ??
    input.world.npcs?.find((n) => n.id === id)?.name ??
    null
  );
}

/**
 * 推导「当前目标」。按序命中以下规则，永不返回「无内容」：
 * 1. 已触发结局时保留结局提示；玩家仍可继续探索；
 * 2. 活跃任务（hidden 永不进入指引）：主线 > 周任务 > 支线，同类最近更新优先；
 *    焦点目标 = 当前阶段第一个未完成 → 回退扁平表第一个未完成 → 全完成进 wrap_up；
 * 3. 有可接任务：explore「寻找新任务」，detail 列出标题与去哪接的线索；
 * 4. 全空：explore「自由探索」。
 */
export function deriveCurrentGoal(input: GoalGuidanceInput): GuidanceGoal {
  const { world } = input;

  // 结局提示优先展示，但不会阻止玩家继续游玩。
  if (input.endingId) {
    const ending = world.endings.find((e) => e.id === input.endingId);
    const name = ending?.name ?? input.endingId;
    const detail = [ending?.description, "故事已抵达一个结局；你仍可继续探索、完成其他任务，或回档开启分支。"].filter(Boolean).join(" ");
    return {
      kind: "ending",
      questId: null,
      questTitle: "",
      questType: null,
      stageIndex: 0,
      stageTitle: "",
      objective: null,
      summary: `结局 · ${name}`,
      detail,
      targetLocationId: null,
      targetCharacterId: null,
      progress: 1,
      actionableHere: false,
    };
  }

  // 规则 2：活跃任务（hidden 永不进入指引）
  const active = sortQuestsForDisplay(
    input.quests.filter((q) => q.status === "active" && q.type !== "hidden"),
  );
  const quest = active[0];
  if (quest) {
    const def = questDefinitionOf(world, quest);
    const stageTitle = currentStageDefinition(quest, def)?.title ?? "";
    const stageObjectives = questStageObjectives(quest, def);
    // 焦点目标：阶段内第一个未完成；阶段内全完成（阶段推进事件尚未派生的瞬态）回退扁平表
    const focus =
      stageObjectives.find((o) => !o.completed) ?? quest.objectives.find((o) => !o.completed);
    // 进度按当前阶段口径统计（阶段目标为空时回退任务级扁平表）
    const progressList = stageObjectives.length > 0 ? stageObjectives : quest.objectives;
    const progress =
      progressList.length > 0
        ? progressList.filter((o) => o.completed).length / progressList.length
        : 1;

    // 规则 2c：目标全部完成、成功条件尚未结算 → 收尾
    if (!focus) {
      return {
        kind: "wrap_up",
        questId: quest.id,
        questTitle: quest.title,
        questType: quest.type,
        stageIndex: quest.stage,
        stageTitle,
        objective: null,
        summary: `『${quest.title}』即将完成`,
        detail: "任务目标均已达成，成功条件尚未结算，稍候片刻。",
        targetLocationId: null,
        targetCharacterId: null,
        progress: 1,
        actionableHere: false,
        deadlineLabel: input.turnCount === undefined ? undefined : formatQuestDeadline(quest, def, input.turnCount),
      };
    }

    // 解析焦点目标的关联地点/角色（collect 的 targetId 是物品，两者都为 null）
    const targetId = focus.targetId;
    const targetLocationId = targetId && world.locations.some((l) => l.id === targetId) ? targetId : null;
    const targetCharacterId =
      targetId && input.characters.some((c) => c.id === targetId) ? targetId : null;
    const currentLocationId = input.player?.locationId ?? null;
    // actionableHere：目标地点是当前地点、或在相邻可达地点、或目标 NPC 就在当前地点
    const actionableHere =
      (targetLocationId !== null &&
        (targetLocationId === currentLocationId ||
          input.reachableLocationIds.includes(targetLocationId))) ||
      (targetCharacterId !== null && input.npcsHere.some((c) => c.id === targetCharacterId));

    return {
      kind: "objective",
      questId: quest.id,
      questTitle: quest.title,
      questType: quest.type,
      stageIndex: quest.stage,
      stageTitle,
      objective: focus,
      summary: clampSummary(`${quest.title} · ${focus.description}`),
      detail: composeDetail(stageTitle, focus),
      targetLocationId,
      targetCharacterId,
      progress,
      actionableHere,
      deadlineLabel: input.turnCount === undefined ? undefined : formatQuestDeadline(quest, def, input.turnCount),
    };
  }

  // 规则 3：无活跃任务但有可接任务（hidden 仍不进入指引）
  const available = input.quests.filter((q) => q.status === "available" && q.type !== "hidden");
  if (available.length > 0) {
    const lines = sortQuestsForDisplay(available).map((q) => {
      const locNames = q.relatedLocations
        .map((id) => world.locations.find((l) => l.id === id)?.name)
        .filter((n): n is string => !!n)
        .join("、");
      const charNames = q.relatedCharacters
        .map((id) => characterNameOf(input, id))
        .filter((n): n is string => !!n)
        .join("、");
      const hints = [locNames && `地点：${locNames}`, charNames && `人物：${charNames}`]
        .filter(Boolean)
        .join("；");
      return hints ? `『${q.title}』（${hints}）` : `『${q.title}』`;
    });
    return {
      kind: "explore",
      questId: null,
      questTitle: "",
      questType: null,
      stageIndex: 0,
      stageTitle: "",
      objective: null,
      summary: "寻找新任务",
      detail: `可接任务：${lines.join("；")}`,
      targetLocationId: null,
      targetCharacterId: null,
      progress: 0,
      actionableHere: false,
    };
  }

  // 规则 4：全空 → 自由探索
  return {
    kind: "explore",
    questId: null,
    questTitle: "",
    questType: null,
    stageIndex: 0,
    stageTitle: "",
    objective: null,
    summary: "自由探索",
    detail: "与人交谈、探索未至之地，故事会由此展开",
    targetLocationId: null,
    targetCharacterId: null,
    progress: 0,
    actionableHere: false,
  };
}

/**
 * 顶栏单行摘要：objective / wrap_up 附带进度百分比，explore / ending 直接用 summary。
 */
export function formatGoalSummary(goal: GuidanceGoal): string {
  if (goal.kind === "objective" || goal.kind === "wrap_up") {
    const pct = Math.round(Math.min(1, Math.max(0, goal.progress)) * 100);
    return `${goal.summary}（${pct}%）`;
  }
  return goal.summary;
}

/** 事件命中判定：类型相同，且 targetId 兼容匹配 payload.toLocationId / characterId / questId / event.targetIds */
function matchEventTarget(event: GameEvent, eventType: string, targetId?: EntityId): boolean {
  if (event.type !== eventType) return false;
  if (!targetId) return true;
  const p = event.payload;
  return (
    p.toLocationId === targetId ||
    p.characterId === targetId ||
    p.questId === targetId ||
    (event.targetIds ?? []).includes(targetId)
  );
}

/** objectiveCompleted 判定：进度事件达标，或任务状态里该目标已标记完成 */
function matchObjectiveCompleted(
  cond: { questId: EntityId; objectiveId: string },
  events: GameEvent[],
  quests: QuestState[],
): boolean {
  // 世界任务的实例 id 与定义 id 同值，周任务不一致，故双向对齐后比对
  const related = quests.filter((q) => q.id === cond.questId || q.definitionId === cond.questId);
  const questIds = new Set<EntityId>([cond.questId]);
  for (const q of related) {
    questIds.add(q.id);
    questIds.add(q.definitionId);
  }

  // 事件侧：QUEST_OBJECTIVE_PROGRESS 且 payload 命中该 quest/objective 且 current >= required
  const byEvent = events.some((e) => {
    if (e.type !== "QUEST_OBJECTIVE_PROGRESS") return false;
    const p = e.payload;
    if (!questIds.has(String(p.questId)) || String(p.objectiveId) !== cond.objectiveId) return false;
    const current = Number(p.current);
    const required = Number(p.required ?? 1);
    return Number.isFinite(current) && Number.isFinite(required) && current >= required;
  });
  if (byEvent) return true;

  // 状态侧：该目标 completed === true
  return related.some((q) => q.objectives.some((o) => o.objectiveId === cond.objectiveId && o.completed));
}

/**
 * 教程步骤完成判定（事件 → 完成状态）：
 * - `{ kind: "event" }`：命中事件类型；有 targetId 时兼容匹配 payload.toLocationId / characterId / questId / event.targetIds；
 * - `{ kind: "questAccepted" }`：同 QUEST_ACCEPTED；
 * - `{ kind: "objectiveCompleted" }`：进度事件 current >= required，或任务状态中该目标已完成；
 * - `{ kind: "manual" }`：恒 false（只能由玩家点「下一步」）。
 */
export function matchTutorialCompletion(
  cond: TutorialCompletion,
  events: GameEvent[],
  quests: QuestState[],
): boolean {
  switch (cond.kind) {
    case "event":
      return events.some((e) => matchEventTarget(e, cond.eventType, cond.targetId));
    case "questAccepted":
      // 便捷别名：等价于 { kind: "event", eventType: "QUEST_ACCEPTED", targetId: questId }
      return events.some((e) => matchEventTarget(e, "QUEST_ACCEPTED", cond.questId));
    case "objectiveCompleted":
      return matchObjectiveCompleted(cond, events, quests);
    case "manual":
      // 只能由玩家点「下一步」，事件/状态永远推不出来
      return false;
  }
}
