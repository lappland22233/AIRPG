/**
 * 内建自定义条件包：为内置模板世界声明的 custom 条件提供确定性求值器。
 *
 * 未注册的 custom 条件在 evaluateCondition 中静默返回 false，任务/结局/通行条件
 * 会永远不成立且不报错。本包补齐内置模板所需的条件语义，并配合
 * findUnregisteredConditions 在世界启动时校验「声明的条件是否都有求值器」。
 *
 * 求值器不绑定具体世界：全部从 state.world / state 结构推导，注册一次即可服务所有世界；
 * 插件注册同名条件时以插件为准（本包只在缺失时补齐）。
 */

import type { QuestDefinition, RuleCondition, WorldDefinition } from "@/types";
import type { GameState } from "./game-state";
import { hasCustomCondition, registerCustomCondition } from "./quest-engine";
import { findPlayer } from "./state-utils";
import { QUEST_TIMEOUT_REASON } from "./quest-deadline";

type ConditionSlot = "successConditions" | "failureConditions";
type Evaluator = (params: Record<string, unknown>, state: GameState) => boolean;

/* findPlayer 统一由 ./state-utils 提供（P3 重复实现合并） */

/** 在指定槽位声明了该条件的世界任务定义 */
function declaringQuest(state: GameState, conditionId: string, slot: ConditionSlot): QuestDefinition | undefined {
  return state.world.quests.find((q) =>
    (q[slot] ?? []).some((c) => c.kind === "custom" && c.conditionId === conditionId),
  );
}

function questStateOf(state: GameState, def: QuestDefinition) {
  return state.quests.get(def.id) ?? [...state.quests.values()].find((q) => q.definitionId === def.id);
}

/**
 * 时限只能由下一次探索行动前的运行时边界结算。
 * 不凭当前计数提前失败，否则最后一次行动的 AI 后续结果来不及完成任务。
 */
function questTimedOutEvaluator(conditionId: string): Evaluator {
  return (_params, state) => {
    const def = declaringQuest(state, conditionId, "failureConditions");
    if (!def) return false;
    const quest = questStateOf(state, def);
    return quest?.status === "failed" && quest.history.some(
      (entry) => entry.to === "failed" && entry.note === QUEST_TIMEOUT_REASON,
    );
  };
}

/** 成功条件：任务自身的任务级目标（def.objectives，即各阶段之外的收束目标）全部完成 */
function questObjectivesEvaluator(conditionId: string): Evaluator {
  return (_params, state) => {
    const def = declaringQuest(state, conditionId, "successConditions");
    if (!def || def.objectives.length === 0) return false;
    const quest = questStateOf(state, def);
    if (!quest) return false;
    return def.objectives.every(
      (o) => quest.objectives.find((q) => q.objectiveId === o.objectiveId)?.completed === true,
    );
  };
}

/** 成功条件：任务级目标全部完成，且玩家位于任务的关联地点（交付类条件） */
function deliveredAtRelatedLocationEvaluator(conditionId: string): Evaluator {
  const objectivesDone = questObjectivesEvaluator(conditionId);
  return (params, state) => {
    if (!objectivesDone(params, state)) return false;
    const def = declaringQuest(state, conditionId, "successConditions");
    const player = findPlayer(state);
    const target = def?.relatedLocations[0];
    if (!player || !target) return false;
    return player.locationId === target;
  };
}

/** 主任务最终阶段的目标地点（从最后一个阶段向前找 reach 目标） */
function finalReachTarget(def: QuestDefinition): string | undefined {
  for (let i = def.stages.length - 1; i >= 0; i--) {
    const reach = def.stages[i].objectives.find((o) => o.type === "reach" && o.targetId);
    if (reach?.targetId) return reach.targetId;
  }
  return undefined;
}

/** 结局条件：主任务已完成，且玩家回到主任务最终阶段的目标地点（灯塔重燃） */
const mainQuestRelitEvaluator: Evaluator = (_params, state) => {
  const main = state.world.quests.find((q) => q.type === "main");
  if (!main) return false;
  const quest = questStateOf(state, main);
  if (quest?.status !== "completed") return false;
  const player = findPlayer(state);
  const target = finalReachTarget(main);
  return !!player && !!target && player.locationId === target;
};

/**
 * 通行条件：潮汐窗口。
 * 世界时间为连续分钟；默认每 720 分钟一个潮汐周期，前 180 分钟为退潮
 * （可用 params.cycleMinutes / windowMinutes / offsetMinutes 覆写）。
 */
const tideWindowEvaluator: Evaluator = (params, state) => {
  const cycle = Number(params.cycleMinutes) > 0 ? Number(params.cycleMinutes) : 720;
  const window = Number(params.windowMinutes) > 0 ? Number(params.windowMinutes) : 180;
  const offset = Number(params.offsetMinutes) || 0;
  const phase = (((state.worldTime - offset) % cycle) + cycle) % cycle;
  return phase < window;
};

/** 通行条件：持有或装备饰品位（凭证/伪装类）物品 */
const holdsTrinketEvaluator: Evaluator = (_params, state) => {
  const player = findPlayer(state);
  if (!player) return false;
  const trinkets = new Set(state.world.items.filter((i) => i.equipSlot === "trinket").map((i) => i.id));
  if (trinkets.size === 0) return false;
  if (player.inventory.some((s) => s.quantity > 0 && trinkets.has(s.itemId))) return true;
  for (const instanceId of Object.values(player.equipment)) {
    if (!instanceId) continue;
    const instance = state.itemInstances.get(instanceId);
    if (instance && trinkets.has(instance.itemId)) return true;
  }
  return false;
};

/** 内置模板世界使用的全部自定义条件 */
const BUILTIN_CONDITIONS: Record<string, Evaluator> = {
  missing_person_found: questObjectivesEvaluator("missing_person_found"),
  missing_person_lost: questTimedOutEvaluator("missing_person_lost"),
  ritual_record_delivered: deliveredAtRelatedLocationEvaluator("ritual_record_delivered"),
  lighthouse_relit: mainQuestRelitEvaluator,
  low_tide: tideWindowEvaluator,
  signal_traced: questObjectivesEvaluator("signal_traced"),
  signal_lost: questTimedOutEvaluator("signal_lost"),
  drone_stopped: questObjectivesEvaluator("drone_stopped"),
  has_access: holdsTrinketEvaluator,
};

/** 补齐缺失的内建条件（幂等：已注册的同名条件不会被覆盖） */
export function ensureBuiltinConditions(): void {
  for (const [conditionId, evaluator] of Object.entries(BUILTIN_CONDITIONS)) {
    if (!hasCustomCondition(conditionId)) registerCustomCondition(conditionId, evaluator);
  }
}

export interface UnregisteredCondition {
  conditionId: string;
  where: string;
}

/** 世界声明的、当前没有求值器的自定义条件（用于启动前校验，避免静默永不成立） */
export function findUnregisteredConditions(world: WorldDefinition): UnregisteredCondition[] {
  const missing: UnregisteredCondition[] = [];
  const check = (conditions: RuleCondition[] | undefined, where: string): void => {
    for (const cond of conditions ?? []) {
      if (cond.kind === "custom" && !hasCustomCondition(cond.conditionId)) {
        missing.push({ conditionId: cond.conditionId, where });
      }
    }
  };

  for (const quest of world.quests) {
    check(quest.successConditions, `任务「${quest.title}」成功条件`);
    check(quest.failureConditions, `任务「${quest.title}」失败条件`);
  }
  // 周任务候选池的成功/失败条件同样必须有求值器（否则生成的周任务永远无法完成/失败）
  for (const tpl of world.weeklyQuestPool ?? []) {
    check(tpl.successConditions, `周任务模板「${tpl.title}」成功条件`);
    check(tpl.failureConditions, `周任务模板「${tpl.title}」失败条件`);
  }
  for (const rule of world.ruleset.endingConditions) {
    check(rule.conditions, `结局条件 ${rule.endingId}`);
  }
  for (const location of world.locations) {
    check(location.enterConditions, `地点「${location.name}」进入条件`);
  }
  for (const connection of world.connections) {
    check(connection.conditions, `连接条件 ${connection.id}`);
  }
  return missing;
}
