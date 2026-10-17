/**
 * 任务引擎：实例化、目标推导、阶段推进、成败判定、奖励事件构造。
 * 任务状态只能由事件推进（applyEvents 归约）；本模块负责从事件派生目标进度事件。
 */

import { uuid } from "@/db/uuid";
import type {
  GameEvent,
  ObjectiveDefinition,
  ProposedEvent,
  QuestDefinition,
  QuestState,
  RuleCondition,
} from "@/types";
import type { GameState } from "./game-state";
import { canTransition } from "./quest-transitions";
import { weekIndexAt } from "./weekly-quest-engine";
import { favorabilityOf, rewardMultiplierOf, TRUST_PER_QUEST } from "@/modules/relations/favorability";

/**
 * 任务定义查找：世界定义优先（静态任务），查不到时回退周任务的内联定义快照。
 * 周任务定义不在 world.quests 中（快照不含 world），必须靠 weeklyDefinition 还原。
 */
export function questDefinitionOf(state: GameState, quest: QuestState): QuestDefinition | undefined {
  return state.world.quests.find((q) => q.id === quest.definitionId) ?? quest.weeklyDefinition;
}

/** 目标平铺：各阶段目标 + 任务级目标（按 objectiveId 去重，先阶段后任务级） */
export function objectivesOf(def: QuestDefinition): ObjectiveDefinition[] {
  const all: ObjectiveDefinition[] = [];
  const seen = new Set<string>();
  for (const stage of def.stages) {
    for (const o of stage.objectives) {
      if (!seen.has(o.objectiveId)) {
        seen.add(o.objectiveId);
        all.push(o);
      }
    }
  }
  for (const o of def.objectives) {
    if (!seen.has(o.objectiveId)) {
      seen.add(o.objectiveId);
      all.push(o);
    }
  }
  return all;
}

/** 实例化世界任务（初始状态：隐藏/前置未满足 = locked，否则 available） */
export function instantiateQuests(state: GameState): void {
  for (const def of state.world.quests) {
    const prereqsMet = def.prerequisites.every((pre) => {
      const preState = state.quests.get(pre);
      return preState?.status === "completed";
    });
    const status: QuestState["status"] = def.type === "hidden" || !prereqsMet ? "locked" : "available";
    // 目标 = 各阶段目标 + 任务级目标（按 objectiveId 去重）
    const allObjectives = objectivesOf(def);
    state.quests.set(def.id, {
      id: def.id,
      definitionId: def.id,
      worldId: state.worldId,
      timelineId: state.timelineId,
      title: def.title,
      type: def.type,
      status,
      stage: 0,
      objectives: allObjectives.map((o) => ({
        objectiveId: o.objectiveId,
        description: o.description,
        type: o.type,
        targetId: o.targetId,
        required: o.required,
        current: 0,
        completed: false,
        dynamicRule: o.dynamicRule,
      })),
      createdAt: state.worldTime,
      updatedAt: state.worldTime,
      history: [],
      relatedCharacters: def.relatedCharacters,
      relatedLocations: def.relatedLocations,
      repeatCount: 0,
      rewardsClaimed: false,
    });
  }
}

/**
 * 可用性刷新：locked → available（前置任务完成时）。
 * 纯函数：只读状态、只产事件——状态迁移一律由 `QUEST_UNLOCKED` 事件经归约器写入
 * （修前直接改 `quest.status` 并借 QUEST_STAGE_CHANGED 记录，导致回放后解锁丢失，见 P2-2）。
 */
export function refreshAvailability(state: GameState): ProposedEvent[] {
  const events: ProposedEvent[] = [];
  for (const quest of state.quests.values()) {
    if (quest.status !== "locked") continue;
    const def = questDefinitionOf(state, quest);
    if (!def || def.type === "hidden") continue;
    const prereqsMet = def.prerequisites.every((pre) => state.quests.get(pre)?.status === "completed");
    if (prereqsMet) {
      events.push({
        type: "QUEST_UNLOCKED",
        payload: { questId: quest.id },
        reason: "前置任务完成，任务解锁",
        importance: "B",
      });
    }
  }
  return events;
}

function objectiveProgressEvent(questId: string, objectiveId: string, current: number, required: number): ProposedEvent {
  return {
    type: "QUEST_OBJECTIVE_PROGRESS",
    payload: { questId, objectiveId, current: Math.min(current, required), required },
    reason: "目标进度推导",
    importance: "B",
  };
}

/**
 * 条件求值用的**投影视图**：把本轮推算出的目标进度以浅拷贝叠加到 quests 上，
 * 供成功/失败条件判定使用——权威状态本身不被修改（P1-5 纯函数约束），
 * 但条件求值能看到「本轮派生事件落地后」的样子，避免把收敛压力推给不动点轮次。
 */
function withProjectedProgress(state: GameState, questId: string, projected: Map<string, number>): GameState {
  if (projected.size === 0) return state;
  const quest = state.quests.get(questId);
  if (!quest) return state;
  const projectedQuest: QuestState = {
    ...quest,
    objectives: quest.objectives.map((objective) => {
      const current = projected.get(objective.objectiveId);
      if (current === undefined) return objective;
      return { ...objective, current, completed: current >= objective.required };
    }),
  };
  const quests = new Map(state.quests);
  quests.set(questId, projectedQuest);
  return { ...state, quests };
}

/**
 * 从新提交的事件推导任务目标/阶段/完成事件（同一事务内随核心事件提交）。
 * 只处理结构化目标（kill/collect/reach/talk）；custom 目标由行动显式产生进度事件。
 *
 * **纯函数约束（P1-5）**：只读 state、只返回事件——推导期不得改权威状态。
 * 目标进度先写进局部投影表用于本轮判定，最终一律由派生的 QUEST_OBJECTIVE_PROGRESS 事件
 * 经归约器写入；阶段/完成判定依赖本轮投影，跨轮依赖交给 resolveDraft 的不动点循环。
 */
export function deriveQuestEvents(state: GameState, triggerEvents: GameEvent[]): ProposedEvent[] {
  const derived: ProposedEvent[] = [];
  const player = [...state.characters.values()].find((c) => c.kind === "player");

  for (const quest of state.quests.values()) {
    if (quest.status !== "active") continue;
    const def = questDefinitionOf(state, quest);
    if (!def) continue;

    // 目标进度：状态型目标（reach/collect）按权威状态求值，
    // 事件型目标（kill/talk）按本次触发事件累计。
    const projected = new Map<string, number>();
    for (const objective of quest.objectives) {
      if (objective.completed) continue;
      let current = objective.current;
      if (objective.type === "reach" && objective.targetId && player) {
        // 状态型：玩家已在目标地点即完成（与到达时机无关，接受任务前到达也有效）
        current = player.locationId === objective.targetId ? objective.required : 0;
      } else if (objective.type === "collect" && objective.targetId && player) {
        // 状态型：按背包现有数量
        current = player.inventory
          .filter((s) => s.itemId === objective.targetId)
          .reduce((sum, s) => sum + s.quantity, 0);
      } else {
        for (const event of triggerEvents) {
          switch (objective.type) {
            case "kill":
              if (event.type === "CHARACTER_DIED" && (!objective.targetId || event.payload.characterId === objective.targetId)) {
                current += 1;
              }
              break;
            case "talk":
              if (event.type === "CHARACTER_TALKED" && (!objective.targetId || event.payload.characterId === objective.targetId)) {
                current += 1;
              }
              break;
            default:
              break;
          }
        }
      }
      if (current !== objective.current) {
        derived.push(objectiveProgressEvent(quest.id, objective.objectiveId, current, objective.required));
        projected.set(objective.objectiveId, Math.min(current, objective.required));
      }
    }
    /** 目标在本轮推算后的完成情况（投影优先，未投影则取权威状态） */
    const isDone = (objective: (typeof quest.objectives)[number]): boolean =>
      objective.completed || (projected.get(objective.objectiveId) ?? objective.current) >= objective.required;

    // 阶段推进：当前阶段目标全部完成 → 下一阶段
    const stageDef = def.stages[quest.stage];
    if (stageDef) {
      const stageObjectiveIds = new Set(stageDef.objectives.map((o) => o.objectiveId));
      const stageObjectives = quest.objectives.filter((o) => stageObjectiveIds.has(o.objectiveId));
      const stageDone = stageObjectives.length > 0 && stageObjectives.every(isDone);
      if (stageDone && quest.stage < def.stages.length - 1) {
        derived.push({
          type: "QUEST_STAGE_CHANGED",
          payload: { questId: quest.id, fromStage: quest.stage, toStage: quest.stage + 1 },
          reason: "当前阶段目标全部完成",
          importance: "A",
        });
      }
    }

    // 成功/失败判定（用投影视图：本轮推算的进度视为已落地，判定不改权威状态）
    const evalState = withProjectedProgress(state, quest.id, projected);
    const success = def.successConditions.every((c) => evaluateCondition(c, evalState, player?.id));
    const failed = def.failureConditions.some((c) => evaluateCondition(c, evalState, player?.id));
    if (success && canTransition(quest.status, "completed")) {
      derived.push({ type: "QUEST_COMPLETED", payload: { questId: quest.id }, reason: "成功条件满足", importance: "S" });
      derived.push(...rewardEvents(def, state, player?.id));
      // 任务完成赢得信任：+TRUST_PER_QUEST（大幅；与对话的小幅 +1 区分）。
      // 方向与 talk 一致：subjectId = 发放者 NPC（持有关系方），targetId = 玩家。
      // 无发放者（或发放者尚未入世）不产事件——归约要求角色必须存在。
      const giverId = rewardGiverOf(def);
      if (giverId && player && state.characters.has(giverId)) {
        derived.push({
          type: "RELATION_CHANGED",
          payload: { subjectId: giverId, targetId: player.id, dimension: "trust", delta: TRUST_PER_QUEST },
          reason: "完成任务，赢得信任",
          importance: "A",
        });
      }
    } else if (failed && canTransition(quest.status, "failed")) {
      derived.push({ type: "QUEST_FAILED", payload: { questId: quest.id, reason: "失败条件触发" }, reason: "失败条件触发", importance: "S" });
    }
  }

  // 解锁刷新
  derived.push(...refreshAvailability(state));
  return derived;
}

/**
 * 奖励发放者解析：`rewardGiverNpcId` 优先，缺省回退 `relatedCharacters[0]`；
 * 两者都没有 → 无发放者，奖励不加成（×1.0）。
 */
function rewardGiverOf(def: QuestDefinition): string | undefined {
  return def.rewardGiverNpcId ?? def.relatedCharacters[0];
}

/**
 * 奖励事件（经验/货币/物品/声望）。
 *
 * 奖励倍率：按「发放者 NPC → 玩家」的好感度档位取 `rewardMultiplierOf`
 * （无发放者 → ×1.0 不加成）；经验/货币/声望按 `Math.round(数值 × 倍率)`，
 * 物品数量取 `Math.max(1, Math.round(数量 × 倍率))`（至少 1，绝不吞掉奖励）。
 * 倍率信息只写进 `reason` 文本——事件载荷 schema `additionalProperties: false`，
 * 不允许塞 `multiplier`/`baseAmount` 之类的额外字段。
 */
export function rewardEvents(def: QuestDefinition, state: GameState, playerId?: string): ProposedEvent[] {
  const events: ProposedEvent[] = [];
  if (!playerId) return events;
  const r = def.rewards;
  const giverId = rewardGiverOf(def);
  const mult = giverId ? rewardMultiplierOf(favorabilityOf(state, giverId, playerId)) : 1;
  const bonusNote = mult > 1 ? `（好感加成 ×${mult}）` : mult < 1 ? `（好感减成 ×${mult}）` : "";
  const reasonText = `任务奖励：${def.title}${bonusNote}`;
  if (r.experience) {
    events.push({
      type: "EXPERIENCE_GAINED",
      actorId: playerId,
      payload: { characterId: playerId, amount: Math.round(r.experience * mult), totalAfter: 0 },
      reason: reasonText,
      importance: "B",
    });
  }
  for (const [currencyId, amount] of Object.entries(r.currencies ?? {})) {
    events.push({
      type: "GOLD_CHANGED",
      actorId: playerId,
      payload: { currencyId, delta: Math.round(amount * mult), reason: reasonText, balanceAfter: 0 },
      reason: reasonText,
      importance: "B",
    });
  }
  for (const item of r.items ?? []) {
    events.push({
      type: "ITEM_ACQUIRED",
      actorId: playerId,
      payload: {
        itemId: item.itemId,
        // 物品下限 1：倍率再低也不能把奖励物品减没
        quantity: Math.max(1, Math.round(item.quantity * mult)),
        instanceId: uuid(),
        source: reasonText,
      },
      reason: reasonText,
      importance: "A",
    });
  }
  for (const [factionId, delta] of Object.entries(r.reputation ?? {})) {
    events.push({
      type: "FACTION_REPUTATION_CHANGED",
      actorId: playerId,
      payload: { factionId, delta: Math.round(delta * mult), valueAfter: 0 },
      reason: reasonText,
      importance: "A",
    });
  }
  return events;
}

/**
 * 自定义条件求值器注册表。
 * 世界/插件可注册 conditionId → 求值函数（对应插件扩展点 questCondition）。
 * 未登记的自定义条件一律返回 false（保守：不满足）。
 */
const customEvaluators = new Map<string, (params: Record<string, unknown>, state: GameState) => boolean>();

export function registerCustomCondition(
  conditionId: string,
  evaluator: (params: Record<string, unknown>, state: GameState) => boolean,
): void {
  customEvaluators.set(conditionId, evaluator);
}

export function unregisterCustomCondition(conditionId: string): void {
  customEvaluators.delete(conditionId);
}

/** 是否已有该自定义条件的求值器（内建条件包补齐与启动校验使用） */
export function hasCustomCondition(conditionId: string): boolean {
  return customEvaluators.has(conditionId);
}

/** 结构化条件求值（custom 条件查注册表，未登记返回 false） */
export function evaluateCondition(cond: RuleCondition, state: GameState, subjectId?: string): boolean {
  switch (cond.kind) {
    case "alive":
      return state.characters.get(cond.entityId)?.alive ?? false;
    case "atLocation":
      return state.characters.get(cond.entityId)?.locationId === cond.locationId;
    case "questStatus":
      return state.quests.get(cond.questId)?.status === cond.status;
    case "questStage":
      return state.quests.get(cond.questId)?.stage === cond.stage;
    case "questObjectivesCompleted": {
      // 任务目标全部完成；空目标恒为未完成（防「生成即完成」）
      const q = state.quests.get(cond.questId);
      return !!q && q.objectives.length > 0 && q.objectives.every((o) => o.completed);
    }
    case "questCount": {
      // 按类型/状态统计任务数量（周任务完成度由此进入结局条件）
      const typeFilter = cond.questType ?? "any";
      const statusFilter = cond.status ?? "any";
      let count = 0;
      for (const q of state.quests.values()) {
        if (typeFilter !== "any" && q.type !== typeFilter) continue;
        if (statusFilter !== "any" && q.status !== statusFilter) continue;
        count += 1;
      }
      return compare(count, cond.op, cond.value);
    }
    case "weeklyStreak": {
      // 连续「有完成周任务」的周数：自当前周向前数连续命中
      const completedWeeks = new Set<number>();
      for (const q of state.quests.values()) {
        if (q.type === "weekly" && q.status === "completed" && q.weekIndex !== undefined) {
          completedWeeks.add(q.weekIndex);
        }
      }
      let streak = 0;
      for (let w = weekIndexAt(state.world, state.worldTime); w >= 0; w--) {
        if (!completedWeeks.has(w)) break;
        streak += 1;
      }
      return compare(streak, cond.op, cond.value);
    }
    case "hasItem": {
      const c = state.characters.get(cond.entityId);
      if (!c) return false;
      const count = c.inventory.filter((s) => s.itemId === cond.itemId).reduce((sum, s) => sum + s.quantity, 0);
      return count >= (cond.quantity ?? 1);
    }
    case "attribute": {
      const c = state.characters.get(cond.entityId);
      const value = c?.finalAttributes[cond.attribute];
      if (value === undefined) return false;
      return compare(value, cond.op, cond.value);
    }
    case "relation": {
      const c = state.characters.get(cond.subjectId);
      const value = c?.relationships[cond.targetId]?.dimensions[cond.dimension as "trust"];
      if (value === undefined) return false;
      return compare(value, cond.op, cond.value);
    }
    case "factionReputation": {
      const value = state.factionRelations[cond.factionId];
      if (value === undefined) return false;
      return compare(value, cond.op, cond.value);
    }
    case "custom": {
      const evaluator = customEvaluators.get(cond.conditionId);
      return evaluator ? evaluator(cond.params ?? {}, state) : false;
    }
    default:
      return false;
  }
}

function compare(a: number, op: ">=" | "<=" | ">" | "<" | "==", b: number): boolean {
  switch (op) {
    case ">=":
      return a >= b;
    case "<=":
      return a <= b;
    case ">":
      return a > b;
    case "<":
      return a < b;
    case "==":
      return a === b;
  }
}

/** 超时检查（时间推进后调用） */
export function checkQuestTimeouts(state: GameState): ProposedEvent[] {
  const events: ProposedEvent[] = [];
  for (const quest of state.quests.values()) {
    if (quest.status !== "active") continue;
    const def = questDefinitionOf(state, quest);
    if (!def?.timeoutTurns) continue;
    // 以回合数近似超时（世界时间为连续值，此处用 turnCount 差值）
    const startedTurn = quest.history.find((h) => h.to === "active");
    void startedTurn;
    if (state.turnCount > 0 && def.timeoutTurns > 0 && state.turnCount % def.timeoutTurns === 0) {
      // 仅在恰好到达超时回合时触发一次（由 history 记录保证不重复）
      const alreadyFailed = quest.history.some((h) => h.to === "failed");
      if (!alreadyFailed) {
        events.push({
          type: "QUEST_FAILED",
          payload: { questId: quest.id, reason: "超过时限" },
          reason: "任务超时",
          importance: "S",
        });
      }
    }
  }
  return events;
}

export type { ObjectiveDefinition };
