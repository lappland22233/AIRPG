/**
 * 推荐行动推导层（纯函数）：从当前目标与世界状态推导可点按执行的 RecommendedAction 列表。
 *
 * - `pathToward`：按 `world.connections` 做 BFS（注意 `bidirectional`，为 false 时只能 fromId→toId），
 *   返回不含起点的沿途地点 id 序列，不可达返回 `[]`。
 * - `suggestActions`：按焦点目标类型逐条推导（goal 前缀）→ 兜底补足（按钮区永不为空，按序补到 5 条）
 *   → 按 `actionType + targetIds + JSON.stringify(parameters)` 去重（保留 priority 最小者）
 *   → priority 升序返回，上限 5 条。
 * - `steps` 里 `done` 一律填 false，由 UI 层再标已走过。
 */

import { questDefinitionOf } from "./goal-guidance";
import type {
  CharacterState,
  EntityId,
  GuidanceGoal,
  InventorySlot,
  LocationDefinition,
  ObjectiveProgress,
  QuestState,
  RecommendedAction,
  RecommendedStep,
  WorldDefinition,
} from "@/types";

/**
 * 可达地点：地点定义叠加运行时访问次数（`LocationRuntime.visitedCount`，
 * 探索兜底按它升序挑最陌生的地点；缺失视为 0）。
 */
export type ReachableLocation = LocationDefinition & { visitedCount?: number };

/** 推荐行动推导输入：只含推导所需的只读数据 */
export interface SuggestActionsInput {
  /** 当前目标（deriveCurrentGoal 的产物；explore / wrap_up / ending 无 objective，只走兜底） */
  goal: GuidanceGoal;
  world: WorldDefinition;
  /** 玩家角色（rest 兜底要看 hp / stamina；缺失时不做状态兜底） */
  player: CharacterState | null;
  quests: QuestState[];
  /** 全部角色（解析目标 NPC 所在地点） */
  characters: CharacterState[];
  /** 当前地点的存活 NPC */
  npcsHere: CharacterState[];
  /** 当前可直达的相邻地点（含运行时访问次数） */
  reachableLocations: ReachableLocation[];
  /** 背包条目（CharacterState.inventory） */
  inventory: InventorySlot[];
  /** 可接任务（status === "available"） */
  availableQuests: QuestState[];
  currentLocationId: EntityId;
}

/** 按 `world.connections` 求邻接（bidirectional 为 false 时只能 fromId→toId） */
function neighborsOf(world: WorldDefinition, id: EntityId): EntityId[] {
  const out: EntityId[] = [];
  for (const c of world.connections) {
    if (c.fromId === id) out.push(c.toId);
    else if (c.bidirectional && c.toId === id) out.push(c.fromId);
  }
  return out;
}

/**
 * BFS 求从 fromId 到 toId 的路径：返回不含起点的沿途地点 id 序列（终点为最后一项）。
 * 只看连通结构（通行条件留给行动校验层），不可达或起点即终点返回 `[]`。
 */
export function pathToward(world: WorldDefinition, fromId: EntityId, toId: EntityId): EntityId[] {
  if (fromId === toId) return [];
  const prev = new Map<EntityId, EntityId>();
  const visited = new Set<EntityId>([fromId]);
  const queue: EntityId[] = [fromId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of neighborsOf(world, cur)) {
      if (visited.has(next)) continue;
      visited.add(next);
      prev.set(next, cur);
      if (next === toId) {
        // 回溯出不含起点的路径
        const path: EntityId[] = [];
        let step: EntityId | undefined = toId;
        while (step !== undefined && step !== fromId) {
          path.unshift(step);
          step = prev.get(step);
        }
        return path;
      }
      queue.push(next);
    }
  }
  return [];
}

/** 地点显示名（缺失时回退 id） */
function locationNameOf(world: WorldDefinition, id: EntityId): string {
  return world.locations.find((l) => l.id === id)?.name ?? id;
}

/** 角色显示名（运行时角色优先，世界 NPC 名册兜底） */
function characterNameOf(input: SuggestActionsInput, id: EntityId): string {
  return (
    input.characters.find((c) => c.id === id)?.name ??
    input.world.npcs?.find((n) => n.id === id)?.name ??
    id
  );
}

/** 角色当前所在地点（运行时角色优先，世界 NPC 名册兜底） */
function characterLocationOf(input: SuggestActionsInput, id: EntityId): EntityId | null {
  return (
    input.characters.find((c) => c.id === id)?.locationId ??
    input.world.npcs?.find((n) => n.id === id)?.locationId ??
    null
  );
}

/** 任务关联人物/地点：状态表优先，缺失时回查定义（周任务走 weeklyDefinition 快照） */
function questRelations(
  world: WorldDefinition,
  quest: QuestState | undefined,
): { characters: EntityId[]; locations: EntityId[] } {
  if (!quest) return { characters: [], locations: [] };
  const def = questDefinitionOf(world, quest);
  return {
    characters: quest.relatedCharacters.length > 0 ? quest.relatedCharacters : (def?.relatedCharacters ?? []),
    locations: quest.relatedLocations.length > 0 ? quest.relatedLocations : (def?.relatedLocations ?? []),
  };
}

/** 理由文案前缀按任务类型区分（如「主线目标：进入旧灯塔」） */
function goalReason(goal: GuidanceGoal, objective: ObjectiveProgress): string {
  const prefix =
    goal.questType === "main"
      ? "主线目标："
      : goal.questType === "weekly"
        ? "周任务："
        : goal.questType === "side"
          ? "支线："
          : "目标：";
  return `${prefix}${objective.description}`;
}

/**
 * 组装推荐行动。
 * `id` 含参数序列化：`accept_quest` / `investigate` 等行动的 targetIds 为空，
 * 只靠 targetIds 会撞 key，故把 parameters 一并纳入。
 */
function makeAction(init: {
  actionType: string;
  parameters: Record<string, unknown>;
  targetIds: EntityId[];
  label: string;
  priority: number;
  reason: string;
  source: RecommendedAction["source"];
  steps?: RecommendedStep[];
}): RecommendedAction {
  return {
    id: `${init.actionType}:${init.targetIds.join(",")}:${JSON.stringify(init.parameters)}:${init.source}`,
    label: init.label,
    actionType: init.actionType,
    parameters: init.parameters,
    targetIds: init.targetIds,
    priority: init.priority,
    reason: init.reason,
    steps: init.steps ?? [],
    source: init.source,
  };
}

/**
 * 沿路径生成逐段 move 步骤（done 恒 false，UI 再标已走过）；
 * 首步 label 采用两段式写法「前往 {终点}（先到 {下一跳}）」。
 */
function moveStepsToward(
  input: SuggestActionsInput,
  path: EntityId[],
  chainLabelName: string,
): RecommendedStep[] {
  return path.map((toId, index) => {
    const hopName = locationNameOf(input.world, toId);
    const label =
      index === 0 && path.length > 1 ? `前往 ${chainLabelName}（先到 ${hopName}）` : `前往 ${hopName}`;
    return {
      label,
      actionType: "move",
      parameters: { toLocationId: toId },
      targetIds: [toId],
      done: false,
    };
  });
}

/** 「前往某地」推荐：相邻出单条 move；不相邻出逐段 steps 的两段式 move，不可达返回 null */
function moveTowardAction(
  input: SuggestActionsInput,
  toId: EntityId,
  opts: {
    label: string;
    reason: string;
    priority: number;
    source: RecommendedAction["source"];
    /** 不相邻时的 reason（入参为下一跳地点名） */
    farReason?: (firstHopName: string) => string;
    /** 不相邻时首步 label 里的终点名 */
    chainLabelName?: string;
  },
): RecommendedAction | null {
  const adjacent = input.reachableLocations.some((l) => l.id === toId);
  if (adjacent) {
    return makeAction({
      actionType: "move",
      parameters: { toLocationId: toId },
      targetIds: [toId],
      label: opts.label,
      priority: opts.priority,
      reason: opts.reason,
      source: opts.source,
    });
  }
  const path = pathToward(input.world, input.currentLocationId, toId);
  if (path.length === 0) return null;
  const firstHopName = locationNameOf(input.world, path[0]);
  return makeAction({
    actionType: "move",
    parameters: { toLocationId: toId },
    targetIds: [toId],
    label: opts.label,
    priority: opts.priority,
    reason: opts.farReason ? opts.farReason(firstHopName) : opts.reason,
    source: opts.source,
    steps: moveStepsToward(input, path, opts.chainLabelName ?? locationNameOf(input.world, toId)),
  });
}

/** reach：目标地点在可达列表 → 单条 move；不相邻 → pathToward 两段式 */
function reachActions(input: SuggestActionsInput, objective: ObjectiveProgress): RecommendedAction[] {
  const targetId = objective.targetId;
  if (!targetId) return [];
  const targetName = locationNameOf(input.world, targetId);
  const action = moveTowardAction(input, targetId, {
    label: `前往 ${targetName}`,
    reason: goalReason(input.goal, objective),
    priority: 1,
    source: "goal",
    farReason: (firstHopName) => `目标在 ${targetName}，需先到 ${firstHopName}`,
    chainLabelName: targetName,
  });
  return action ? [action] : [];
}

/** talk：在场直接交谈；不在场出 move 链且末步为 talk；无 targetId 则对在场 NPC 各出一条打听线索 */
function talkActions(input: SuggestActionsInput, objective: ObjectiveProgress): RecommendedAction[] {
  const quest = input.quests.find((q) => q.id === input.goal.questId);
  const relations = questRelations(input.world, quest);
  const targetId = objective.targetId;

  if (targetId) {
    const name = characterNameOf(input, targetId);
    if (input.npcsHere.some((c) => c.id === targetId)) {
      return [
        makeAction({
          actionType: "talk",
          parameters: {},
          targetIds: [targetId],
          label: `与 ${name} 交谈`,
          priority: 1,
          reason: goalReason(input.goal, objective),
          source: "goal",
        }),
      ];
    }
    // 不在此地：找该 NPC 的 locationId，pathToward 出 steps 链，最后一步 talk
    const npcLocationId = characterLocationOf(input, targetId);
    if (!npcLocationId) return [];
    const locName = locationNameOf(input.world, npcLocationId);
    const path =
      npcLocationId === input.currentLocationId
        ? []
        : pathToward(input.world, input.currentLocationId, npcLocationId);
    if (npcLocationId !== input.currentLocationId && path.length === 0) return [];
    const steps: RecommendedStep[] = [
      ...moveStepsToward(input, path, locName),
      {
        label: `与 ${name} 交谈`,
        actionType: "talk",
        parameters: {},
        targetIds: [targetId],
        done: false,
      },
    ];
    return [
      makeAction({
        actionType: "talk",
        parameters: {},
        targetIds: [targetId],
        label: `前往 ${locName} 找 ${name}`,
        priority: 1,
        reason: goalReason(input.goal, objective),
        source: "goal",
        steps,
      }),
    ];
  }

  // 无 targetId：对 npcsHere 各出一条（任务关联人物优先）
  const ordered = [...input.npcsHere].sort(
    (a, b) =>
      (relations.characters.includes(a.id) ? 0 : 1) - (relations.characters.includes(b.id) ? 0 : 1),
  );
  return ordered.map((npc) =>
    makeAction({
      actionType: "talk",
      parameters: {},
      targetIds: [npc.id],
      label: `与 ${npc.name} 交谈，打听线索`,
      priority: 2,
      reason: goalReason(input.goal, objective),
      source: "goal",
    }),
  );
}

/** kill：目标在场 → attack；不在场 → 前往其 locationId 的 steps 链（伏击） */
function killActions(input: SuggestActionsInput, objective: ObjectiveProgress): RecommendedAction[] {
  const targetId = objective.targetId;
  if (!targetId) return [];
  const name = characterNameOf(input, targetId);
  if (input.npcsHere.some((c) => c.id === targetId)) {
    return [
      makeAction({
        actionType: "attack",
        parameters: {},
        targetIds: [targetId],
        label: `攻击 ${name}`,
        priority: 1,
        reason: goalReason(input.goal, objective),
        source: "goal",
      }),
    ];
  }
  const locId = characterLocationOf(input, targetId);
  if (!locId) return [];
  const locName = locationNameOf(input.world, locId);
  const path =
    locId === input.currentLocationId ? [] : pathToward(input.world, input.currentLocationId, locId);
  if (locId !== input.currentLocationId && path.length === 0) return [];
  // 意图行动仍是 attack，前置 steps 为逐段 move 的伏击路线
  return [
    makeAction({
      actionType: "attack",
      parameters: {},
      targetIds: [targetId],
      label: `前往 ${locName} 伏击 ${name}`,
      priority: 1,
      reason: goalReason(input.goal, objective),
      source: "goal",
      steps: moveStepsToward(input, path, locName),
    }),
  ];
}

/** collect：背包不足时找关联人物（或许能获得）或去关联地点寻找 */
function collectActions(input: SuggestActionsInput, objective: ObjectiveProgress): RecommendedAction[] {
  const targetId = objective.targetId;
  const itemName =
    (targetId ? input.world.items.find((i) => i.id === targetId)?.name : undefined) ??
    objective.description;
  const quest = input.quests.find((q) => q.id === input.goal.questId);
  const relations = questRelations(input.world, quest);
  const have = input.inventory
    .filter((slot) => slot.itemId === targetId)
    .reduce((sum, slot) => sum + (slot.quantity ?? 0), 0);
  const need = Math.max(1, objective.required - objective.current);
  if (have >= need) return []; // 背包已够，无需寻找

  // 优先：在场的关联人物 → talk
  const relatedHere = input.npcsHere.filter((c) => relations.characters.includes(c.id));
  if (relatedHere.length > 0) {
    return relatedHere.map((npc) =>
      makeAction({
        actionType: "talk",
        parameters: {},
        targetIds: [npc.id],
        label: `与 ${npc.name} 交谈`,
        priority: 2,
        reason: `或许能获得 ${itemName}`,
        source: "goal",
      }),
    );
  }

  // 否则：去关联地点寻找（相邻单条 move，不相邻两段式）
  const results: RecommendedAction[] = [];
  for (const locId of relations.locations) {
    if (locId === input.currentLocationId) continue;
    const locName = locationNameOf(input.world, locId);
    const action = moveTowardAction(input, locId, {
      label: `前往 ${locName}`,
      reason: `寻找 ${itemName}`,
      priority: 2,
      source: "goal",
      chainLabelName: locName,
    });
    if (action) results.push(action);
  }
  return results;
}

/** custom：targetId 是地点且不在当前地点 → move 链（同 reach）；其余 → investigate */
function customActions(input: SuggestActionsInput, objective: ObjectiveProgress): RecommendedAction[] {
  const targetId = objective.targetId;
  const isLocation = !!targetId && input.world.locations.some((l) => l.id === targetId);
  if (isLocation && targetId !== input.currentLocationId) {
    return reachActions(input, objective);
  }
  return [
    makeAction({
      actionType: "investigate",
      parameters: { questId: input.goal.questId, objectiveId: objective.objectiveId, progress: 1 },
      targetIds: [],
      label: `调查：${objective.description}`,
      priority: 2,
      reason: goalReason(input.goal, objective),
      source: "goal",
    }),
  ];
}

/** 按焦点目标类型分派推导 */
function actionsForObjective(
  input: SuggestActionsInput,
  objective: ObjectiveProgress,
): RecommendedAction[] {
  switch (objective.type) {
    case "reach":
      return reachActions(input, objective);
    case "talk":
      return talkActions(input, objective);
    case "kill":
      return killActions(input, objective);
    case "collect":
      return collectActions(input, objective);
    case "custom":
      return customActions(input, objective);
    default:
      return [];
  }
}

/**
 * 兜底（按钮区永不为空，按序补到 5 条）：
 * 1. 有可接任务 → accept_quest（hidden 永不进入指引）；
 * 2. hp < 40% 或体力 < 30% → rest（状态不佳）；
 * 3. 探索兜底：按运行时 visitedCount 升序取前 2 个可达地点出 move（自由探索）；
 * 4. 最终兜底：若仍为空，给一条 rest「休息观望」。
 */
function appendFallbacks(input: SuggestActionsInput, candidates: RecommendedAction[]): void {
  // 1. 可接任务 → accept_quest
  for (const q of input.availableQuests) {
    if (candidates.length >= 5) return;
    if (q.type === "hidden") continue;
    candidates.push(
      makeAction({
        actionType: "accept_quest",
        parameters: { questId: q.id },
        // targetIds 只能放角色/地点 id（action-validator 第 4 步会拒绝其它 id）；
        // 任务 id 必须走 parameters.questId，否则会被 target_not_found 拒绝
        targetIds: [],
        label: `接受任务『${q.title}』`,
        priority: 2,
        reason: "有新任务可接",
        source: "quest_available",
      }),
    );
  }

  // 2. 状态不佳 → rest
  const player = input.player;
  const exhausted = !!player && (player.hp < player.maxHp * 0.4 || player.stamina < player.maxStamina * 0.3);
  if (candidates.length < 5 && exhausted) {
    candidates.push(
      makeAction({
        actionType: "rest",
        parameters: { hours: 1 },
        targetIds: [],
        label: "休息恢复",
        priority: 3,
        reason: "状态不佳",
        source: "context",
      }),
    );
  }

  // 3. 探索兜底：按运行时访问次数升序挑最陌生的可达地点（至多 2 个）
  const sorted = [...input.reachableLocations].sort(
    (a, b) => (a.visitedCount ?? 0) - (b.visitedCount ?? 0),
  );
  let exploreAdded = 0;
  for (const loc of sorted) {
    if (candidates.length >= 5 || exploreAdded >= 2) break;
    candidates.push(
      makeAction({
        actionType: "move",
        parameters: { toLocationId: loc.id },
        targetIds: [loc.id],
        label: `探索：前往 ${loc.name}`,
        priority: 4,
        reason: "自由探索",
        source: "context",
      }),
    );
    exploreAdded += 1;
  }

  // 4. 最终兜底：仍为空给一条休息观望
  if (candidates.length === 0) {
    candidates.push(
      makeAction({
        actionType: "rest",
        parameters: { hours: 1 },
        targetIds: [],
        label: "休息观望",
        priority: 5,
        reason: "暂无明确目标",
        source: "context",
      }),
    );
  }
}

/** 去重（actionType + targetIds + JSON.stringify(parameters)，保留 priority 最小者）→ priority 升序 → 上限 5 条 */
function dedupeAndCap(candidates: RecommendedAction[]): RecommendedAction[] {
  const byKey = new Map<string, RecommendedAction>();
  for (const a of candidates) {
    const key = `${a.actionType}|${a.targetIds.join(",")}|${JSON.stringify(a.parameters)}`;
    const existing = byKey.get(key);
    if (!existing || a.priority < existing.priority) byKey.set(key, a);
  }
  return [...byKey.values()].sort((a, b) => a.priority - b.priority).slice(0, 5);
}

/**
 * 推导推荐行动列表：按焦点目标类型逐条推导 → 兜底补足到 5 条 → 去重、按 priority 升序、上限 5 条。
 * 永不返回空数组（最终兜底 rest「休息观望」）。
 */
export function suggestActions(input: SuggestActionsInput): RecommendedAction[] {
  const candidates: RecommendedAction[] = [];
  const objective = input.goal.objective;
  if (objective) {
    candidates.push(...actionsForObjective(input, objective));
  }
  appendFallbacks(input, candidates);
  return dedupeAndCap(candidates);
}
