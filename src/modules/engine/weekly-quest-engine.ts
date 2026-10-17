/**
 * 周任务引擎：按「周」从候选池确定性抽取周任务，池空时按声明序派生兜底任务。
 *
 * 硬约束（违反会破坏确定性重放）：
 * - 禁止 Math.random：所有「抽取」用 FNV-1a 32 位纯整数哈希，
 *   同一 worldId + 同一 weekIndex 的抽取结果恒定、可重放。
 * - 动态生成的任务定义绝不写入 state.world.quests（SerializedGameState 不含 world，
 *   快照恢复时 world 取自 worldsRepository，运行时注入的定义会丢失）：
 *   定义快照内联进 QuestState.weeklyDefinition，并随 WEEKLY_QUEST_ASSIGNED 事件载荷固化。
 * - 空 successConditions = 立即成功（every([]) === true）：生成的周任务定义绝不能留空成功条件。
 * - QUEST_TRANSITIONS.available 只允许 → active/locked，因此周任务生成即 active；
 *   到期作废落 active → abandoned（合法终态），不产出任何惩罚事件。
 * - 老存档天然兼容：GameState.weeklyWeekIndex 可选，缺省视为「尚未刷新」。
 */

import type {
  ObjectiveDefinition,
  ProposedEvent,
  QuestDefinition,
  QuestRewards,
  RuleCondition,
  WeeklyQuestRules,
  WeeklyQuestTemplate,
  WorldDefinition,
} from "@/types";
import { createDefaultWeeklyQuestRules } from "@/modules/world/world-schema";
import type { GameState } from "./game-state";
import { MINUTES_PER_DAY } from "./time-engine";

/** FNV-1a 32 位哈希（纯整数位运算；imul 保证 32 位乘法无浮点精度损失） */
export function fnv1a32(s: string): number {
  let h = 0x811c9dc5; // FNV-1a 32 位偏置基值
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i) & 0xff; // 按码元低字节异或（输入为 ID/序号/固定盐，ASCII 下与标准字节序一致）
    h = Math.imul(h, 0x01000193); // FNV 质数 16777619
  }
  return h >>> 0; // 无符号 32 位，保证 % M 非负
}

/** 抽取种子：同 world + 同 week + 同 slot + 同 salt 恒定 */
export function weekSeed(worldId: string, weekIndex: number, slot: number, salt: string): number {
  return fnv1a32(`${worldId}#${weekIndex}#${slot}#${salt}`);
}

/** 周任务规则缺省补全（老世界无 time.weekly，或只写了部分字段，也能跑） */
export function weeklyRulesOf(world: WorldDefinition): WeeklyQuestRules {
  const defaults = createDefaultWeeklyQuestRules();
  const raw = world.ruleset.time.weekly;
  return {
    enabled: raw?.enabled ?? defaults.enabled,
    periodDays: raw?.periodDays ?? defaults.periodDays,
    questsPerWeek: raw?.questsPerWeek ?? defaults.questsPerWeek,
    autoDeriveWhenPoolEmpty: raw?.autoDeriveWhenPoolEmpty ?? defaults.autoDeriveWhenPoolEmpty,
    derivedEndingInfluence: raw?.derivedEndingInfluence ?? defaults.derivedEndingInfluence,
  };
}

/** 周期长度（分钟）：periodDays × MINUTES_PER_DAY（periodDays 非法时回退默认 7 天，防除零） */
function weekMinutesOf(world: WorldDefinition): number {
  const periodDays = weeklyRulesOf(world).periodDays;
  const safeDays = Number.isFinite(periodDays) && periodDays > 0 ? Math.floor(periodDays) : 7;
  return safeDays * MINUTES_PER_DAY;
}

/**
 * 世界时间所在周序号（0 起）：
 * max(0, floor((worldTime - time.startWorldTime) / (periodDays × MINUTES_PER_DAY)))
 * 恰好落在周界上的时刻归入下一周；早于开局纪元的负值钳制为 0。
 */
export function weekIndexAt(world: WorldDefinition, worldTime: number): number {
  const epoch = world.ruleset.time.startWorldTime;
  return Math.max(0, Math.floor((worldTime - epoch) / weekMinutesOf(world)));
}

/** 第 weekIndex 周的到期世界时间（分钟）：epoch + (weekIndex + 1) × 周分钟数 */
export function expiresAtWorldTimeOf(world: WorldDefinition, weekIndex: number): number {
  const epoch = world.ruleset.time.startWorldTime;
  return epoch + (weekIndex + 1) * weekMinutesOf(world);
}

/** 周任务模板 → 任务定义快照（id 以模板 id 为稳定锚点） */
function templateQuestOf(world: WorldDefinition, weekIndex: number, slot: number, tpl: WeeklyQuestTemplate): QuestDefinition {
  const id = `weekly:${weekIndex}:${slot}:${tpl.id}`;
  const successConditions: RuleCondition[] =
    tpl.successConditions && tpl.successConditions.length > 0
      ? tpl.successConditions
      : // 硬约束：绝不能留空成功条件（空 = 立即成功）；缺省用「目标全部完成」
        [{ kind: "questObjectivesCompleted", questId: id }];
  return {
    id,
    title: tpl.title,
    description: tpl.description,
    type: "weekly",
    repeatable: false,
    prerequisites: [],
    stages: tpl.stages ?? [],
    objectives: tpl.objectives,
    successConditions,
    // 缺省不设失败条件（到期走「作废不惩罚」）；世界作者显式配置时按配置生效
    failureConditions: tpl.failureConditions ?? [],
    // 不设 timeoutTurns：周任务由到期时间管理生命周期
    rewards: tpl.rewards,
    relatedCharacters: tpl.relatedCharacters ?? [],
    relatedLocations: tpl.relatedLocations ?? [],
    endingInfluences: tpl.endingInfluences,
  };
}

/** 模板池抽取：池 M 条取 K（M < K 只取 M 条不重复），冲突线性探测 */
function drawFromPool(world: WorldDefinition, weekIndex: number, pool: WeeklyQuestTemplate[], count: number): QuestDefinition[] {
  const used = new Set<number>();
  const picked: WeeklyQuestTemplate[] = [];
  for (let slot = 0; slot < count; slot++) {
    let idx = weekSeed(world.id, weekIndex, slot, "tpl") % pool.length;
    while (used.has(idx)) idx = (idx + 1) % pool.length; // 线性探测直到未占用
    used.add(idx);
    picked.push(pool[idx]);
  }
  return picked.map((tpl, slot) => templateQuestOf(world, weekIndex, slot, tpl));
}

/** 派生兜底奖励中的货币：10 + 5 × bonus（无货币定义则不给） */
function derivedCurrencyOf(world: WorldDefinition, bonus: number): Record<string, number> | undefined {
  const currency = world.currencies[0];
  if (!currency) return undefined;
  return { [currency.id]: 10 + 5 * bonus };
}

/**
 * 派生兜底任务（池空且 autoDeriveWhenPoolEmpty）。
 * 候选表按声明序（作者可控，哈希只决定下标）：
 * kind = ["reach","talk","collect"][weekSeed(...,"kind") % (有 NPC ? 3 : 2)]
 */
function deriveOneQuest(world: WorldDefinition, weekIndex: number, slot: number, hasNpc: boolean): QuestDefinition | undefined {
  const kind = (["reach", "talk", "collect"] as const)[weekSeed(world.id, weekIndex, slot, "kind") % (hasNpc ? 3 : 2)];
  const id = `weekly:${weekIndex}:${slot}:derived`;
  const npcs = world.npcs ?? [];

  let objective: ObjectiveDefinition;
  let experience: number;
  let currencyBonus: number;
  let relatedCharacters: string[] = [];
  let relatedLocations: string[] = [];

  if (kind === "reach") {
    if (world.locations.length === 0) return undefined;
    const loc = world.locations[weekSeed(world.id, weekIndex, slot, "loc") % world.locations.length];
    objective = { objectiveId: "d1", description: `前往「${loc.name}」`, type: "reach", targetId: loc.id, required: 1 };
    experience = 30 + 5 * loc.dangerLevel;
    currencyBonus = loc.dangerLevel;
    relatedLocations = [loc.id];
  } else if (kind === "talk") {
    const npc = npcs[weekSeed(world.id, weekIndex, slot, "npc") % npcs.length];
    if (!npc) return undefined;
    objective = { objectiveId: "d1", description: `与「${npc.name}」交谈`, type: "talk", targetId: npc.id, required: 1 };
    experience = 20;
    currencyBonus = 0;
    relatedCharacters = [npc.id];
  } else {
    if (world.items.length === 0) return undefined;
    const item = world.items[weekSeed(world.id, weekIndex, slot, "item") % world.items.length];
    const required = 1 + (weekSeed(world.id, weekIndex, slot, "qty") % 3);
    objective = { objectiveId: "d1", description: `收集 ${required} 个「${item.name}」`, type: "collect", targetId: item.id, required };
    experience = 20 + 15 * required;
    currencyBonus = required;
  }

  const currencies = derivedCurrencyOf(world, currencyBonus);
  const rewards: QuestRewards = { experience, ...(currencies ? { currencies } : {}) };
  const endingInfluences: string[] =
    weeklyRulesOf(world).derivedEndingInfluence && world.endings.length > 0
      ? [world.endings[weekSeed(world.id, weekIndex, slot, "end") % world.endings.length].id]
      : [];

  return {
    id,
    title: objective.description,
    description: `第 ${weekIndex + 1} 周的周常委托：${objective.description}。`,
    type: "weekly",
    repeatable: false,
    prerequisites: [],
    stages: [],
    objectives: [objective],
    // 硬约束：成功条件不得为空（空 = 生成即完成）
    successConditions: [{ kind: "questObjectivesCompleted", questId: id }],
    failureConditions: [],
    rewards,
    relatedCharacters,
    relatedLocations,
    endingInfluences,
  };
}

/** 派生兜底任务（按 slot 生成；目标实体列表为空的 kind 直接跳过该 slot） */
function deriveQuests(world: WorldDefinition, weekIndex: number, count: number): QuestDefinition[] {
  const hasNpc = (world.npcs ?? []).length > 0;
  const out: QuestDefinition[] = [];
  for (let slot = 0; slot < count; slot++) {
    const quest = deriveOneQuest(world, weekIndex, slot, hasNpc);
    if (quest) out.push(quest);
  }
  return out;
}

/**
 * 构建第 weekIndex 周的周任务定义：
 * 模板池非空 → 确定性抽取；池空且 autoDeriveWhenPoolEmpty → 派生兜底；否则空。
 */
export function buildWeeklyQuests(world: WorldDefinition, weekIndex: number): QuestDefinition[] {
  const rules = weeklyRulesOf(world);
  const k = Math.max(0, Math.floor(rules.questsPerWeek));
  if (k === 0) return [];
  const pool = world.weeklyQuestPool ?? [];
  if (pool.length > 0) return drawFromPool(world, weekIndex, pool, Math.min(k, pool.length));
  if (!rules.autoDeriveWhenPoolEmpty) return [];
  return deriveQuests(world, weekIndex, k);
}

/**
 * 周任务刷新派生（幂等，用 state.weeklyWeekIndex 做标记）：
 * 1. weekly.enabled === false 恒返回 []；
 * 2. 本周期已刷新过（weeklyWeekIndex >= cur）返回 []；
 * 3. 作废：weekly 且 active 且（到期或陈旧）→ WEEKLY_QUEST_EXPIRED（completed 不作废，无惩罚事件）；
 * 4. 生成：buildWeeklyQuests 逐条 WEEKLY_QUEST_ASSIGNED（payload 内联完整定义快照）；
 * 5. 收尾：WEEKLY_QUESTS_ROLLED（幂等标记，归约后 weeklyWeekIndex = cur）。
 * 多周跳变（长休息一次跨 N 周）：中间周任务直接作废，只为 cur 周生成。
 */
export function deriveWeeklyEvents(state: GameState): ProposedEvent[] {
  const world = state.world;
  if (!weeklyRulesOf(world).enabled) return [];
  const cur = weekIndexAt(world, state.worldTime);
  if (state.weeklyWeekIndex !== undefined && state.weeklyWeekIndex >= cur) return [];

  const events: ProposedEvent[] = [];
  const expiredIds: string[] = [];
  for (const quest of state.quests.values()) {
    if (quest.type !== "weekly" || quest.status !== "active") continue;
    const stale = quest.weekIndex !== undefined && quest.weekIndex < cur;
    const timeUp = quest.expiresAtWorldTime !== undefined && quest.expiresAtWorldTime <= state.worldTime;
    if (!stale && !timeUp) continue;
    expiredIds.push(quest.id);
    events.push({
      type: "WEEKLY_QUEST_EXPIRED",
      payload: {
        questId: quest.id,
        weekIndex: quest.weekIndex ?? cur,
        reason: stale ? "week_advanced" : "expired",
      },
      reason: "周任务到期作废（不惩罚）",
      importance: "B",
    });
  }

  const defs = buildWeeklyQuests(world, cur);
  const expiresAtWorldTime = expiresAtWorldTimeOf(world, cur);
  const questIds: string[] = [];
  for (const def of defs) {
    questIds.push(def.id);
    events.push({
      type: "WEEKLY_QUEST_ASSIGNED",
      payload: { questId: def.id, weekIndex: cur, expiresAtWorldTime, definition: def },
      reason: "周任务自动接取",
      importance: "A",
    });
  }

  events.push({
    type: "WEEKLY_QUESTS_ROLLED",
    payload: {
      weekIndex: cur,
      fromWeekIndex: state.weeklyWeekIndex ?? cur,
      expiresAtWorldTime,
      questIds,
      expiredIds,
    },
    reason: `周任务刷新：第 ${cur + 1} 周`,
    importance: "A",
  });
  return events;
}
