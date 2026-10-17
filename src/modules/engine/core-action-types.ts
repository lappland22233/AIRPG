/**
 * 核心行动类型：移动/交谈/休息/使用物品/装备/卸下/接受任务/交易/攻击/战斗行动。
 * 每个 execute 都是纯函数：读 ctx、产出 ProposedEvent[]。
 */

import { uuid } from "@/db/uuid";
import type { ActionTypeDefinition, ProposedEvent } from "@/types";
import type { GameState } from "./game-state";
import {
  buildAcquireEvents,
  buildEquipEvents,
  buildTradeEvents,
  buildUnequipEvents,
  buildUseItemEvents,
  countInInventory,
} from "./inventory-engine";
import { buildTimeAdvanceEvents } from "./time-engine";
import { resolveAttack, type CombatRollRecord } from "./combat-engine";
import type { CombatState } from "./combat-engine";
import { canTransition } from "./quest-transitions";
import { SeedableRandom } from "./random-source";
import { DIALOGUE_TRUST_CEILING, TRUST_PER_DIALOGUE } from "@/modules/relations/favorability";

/** 行动执行上下文（管道构造，含活跃战斗） */
export interface ActionContext {
  state: GameState;
  random: SeedableRandom;
  rolls: CombatRollRecord[];
  combat?: CombatState;
}

/** 从管道上下文中取运行时状态（runtime 注入的 gameState） */
function stateOf(baseCtx: Parameters<ActionTypeDefinition["execute"]>[1]): GameState {
  const state = baseCtx.gameState;
  if (!state) throw new Error("行动上下文缺少 gameState（runtime 未正确初始化）");
  return state;
}

function requireParam(parameters: Record<string, unknown>, key: string): string {
  const value = parameters[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`缺少参数：${key}`);
  }
  return value;
}

function movementMinutes(state: GameState, fromId: string, toId: string): number {
  const conn = state.world.connections.find(
    (c) => (c.fromId === fromId && c.toId === toId) || (c.bidirectional && c.fromId === toId && c.toId === fromId),
  );
  return conn?.travelMinutes ?? state.world.ruleset.time.minutesPerTurnBase;
}

function connectionExists(state: GameState, fromId: string, toId: string): boolean {
  return state.world.connections.some(
    (c) => (c.fromId === fromId && c.toId === toId) || (c.bidirectional && c.fromId === toId && c.toId === fromId),
  );
}

/**
 * 行动类型工厂：execute 只读 ctx.gameState（runtime 注入），
 * 随机源与判定记录每次调用从管道上下文获取（避免跨 runtime 实例的状态泄漏）。
 */
export function buildCoreActionTypes(): ActionTypeDefinition[] {
  const ctxOf = (baseCtx: Parameters<ActionTypeDefinition["execute"]>[1]): ActionContext => ({
    state: stateOf(baseCtx),
    random: baseCtx.random as SeedableRandom,
    rolls: baseCtx.rolls ?? [],
  });

  return [
    {
      type: "move",
      label: "移动",
      description: "沿连接移动到相邻地点，消耗旅行时间",
      parameterSchema: {
        type: "object",
        properties: { toLocationId: { type: "string" } },
        required: ["toLocationId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const to = requireParam(input.parameters, "toLocationId");
        if (!state.world.locations.some((l) => l.id === to)) throw new Error(`地点不存在：${to}`);
        if (!connectionExists(state, actor.locationId, to)) {
          throw new Error(`没有通往 ${to} 的路线（需先建立连接）`);
        }
        const minutes = movementMinutes(state, actor.locationId, to);
        return [
          {
            type: "PLAYER_MOVED",
            actorId: input.actorId,
            payload: { fromLocationId: actor.locationId, toLocationId: to, travelMinutes: minutes },
            reason: "移动",
            importance: "B",
          },
          ...buildTimeAdvanceEvents(state, minutes, `移动到 ${to}`),
        ];
      },
    },
    {
      type: "talk",
      label: "交谈",
      description: "与目标角色交谈（附带小幅信任提升；玩家原话会送入 AI 叙事）",
      parameterSchema: {
        type: "object",
        properties: {
          topic: { type: "string", maxLength: 200 },
          message: { type: "string", maxLength: 500 },
        },
        required: [],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const targetId = input.targetIds[0];
        if (!targetId) throw new Error("缺少交谈对象");
        const topic = String(input.parameters.topic ?? "");
        const message = input.parameters.message === undefined ? undefined : String(input.parameters.message);
        const events: ProposedEvent[] = [
          {
            type: "CHARACTER_TALKED",
            actorId: input.actorId,
            targetIds: [targetId],
            payload: message === undefined ? { characterId: targetId, topic } : { characterId: targetId, topic, message },
            reason: "交谈",
            importance: "C",
          },
        ];
        // 对话小幅提升 NPC 对玩家的信任，且有天花板：
        // trust >= DIALOGUE_TRUST_CEILING 时对话不再加（「对话只能小幅增加信任并且有上限」，再往上必须靠做事）
        const target = state.characters.get(targetId);
        const currentTrust = target?.relationships[input.actorId]?.dimensions.trust ?? 0;
        if (target && target.kind === "npc" && currentTrust < DIALOGUE_TRUST_CEILING) {
          events.push({
            type: "RELATION_CHANGED",
            actorId: input.actorId,
            targetIds: [targetId],
            payload: {
              subjectId: targetId,
              targetId: input.actorId,
              dimension: "trust",
              delta: TRUST_PER_DIALOGUE,
            },
            reason: "交谈增进了信任",
            importance: "C",
          });
        }
        return events;
      },
    },
    {
      type: "rest",
      label: "休息",
      description: "休息一段时间，恢复生命/魔力/体力",
      parameterSchema: {
        type: "object",
        properties: { hours: { type: "number", minimum: 1, maximum: 24 } },
        required: ["hours"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const hours = Number(input.parameters.hours ?? 1);
        const minutes = Math.floor(hours * 60);
        return [
          ...buildTimeAdvanceEvents(state, minutes, "休息"),
          {
            type: "CHARACTER_HEALED",
            actorId: input.actorId,
            payload: { targetId: input.actorId, amount: Math.floor(actor.maxHp * 0.3 * hours), hpAfter: actor.maxHp },
            reason: "休息恢复",
            importance: "B",
          },
          {
            type: "RESOURCE_RESTORED",
            actorId: input.actorId,
            payload: { targetId: input.actorId, resource: "mp", amount: Math.floor(actor.maxMp * 0.3 * hours) },
            reason: "休息恢复",
            importance: "B",
          },
          {
            type: "RESOURCE_RESTORED",
            actorId: input.actorId,
            payload: { targetId: input.actorId, resource: "stamina", amount: Math.floor(actor.maxStamina * 0.3 * hours) },
            reason: "休息恢复",
            importance: "B",
          },
        ];
      },
    },
    {
      type: "use_item",
      label: "使用物品",
      description: "使用背包中的消耗品",
      parameterSchema: {
        type: "object",
        properties: { itemId: { type: "string" }, quantity: { type: "number", minimum: 1 } },
        required: ["itemId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        return buildUseItemEvents(state, input.actorId, requireParam(input.parameters, "itemId"), Number(input.parameters.quantity ?? 1));
      },
    },
    {
      type: "equip",
      label: "装备",
      description: "装备背包中的装备品",
      parameterSchema: {
        type: "object",
        properties: { itemId: { type: "string" } },
        required: ["itemId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        return buildEquipEvents(state, input.actorId, requireParam(input.parameters, "itemId"));
      },
    },
    {
      type: "unequip",
      label: "卸下装备",
      description: "卸下指定槽位的装备",
      parameterSchema: {
        type: "object",
        properties: { slot: { type: "string" } },
        required: ["slot"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        return buildUnequipEvents(state, input.actorId, requireParam(input.parameters, "slot"));
      },
    },
    {
      type: "accept_quest",
      label: "接受任务",
      description: "接受一个可用任务",
      parameterSchema: {
        type: "object",
        properties: { questId: { type: "string" } },
        required: ["questId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const quest = state.quests.get(requireParam(input.parameters, "questId"));
        if (!quest) throw new Error("任务不存在");
        if (!canTransition(quest.status, "active")) {
          throw new Error(`任务当前状态为 ${quest.status}，无法接受`);
        }
        return [{ type: "QUEST_ACCEPTED", payload: { questId: quest.id }, reason: "玩家接受任务", importance: "A" }];
      },
    },
    {
      type: "trade",
      label: "交易",
      description: "与目标交易（原子性：全部条件满足才生效）",
      parameterSchema: {
        type: "object",
        properties: {
          giveGold: { type: "number", minimum: 0 },
          receiveGold: { type: "number", minimum: 0 },
          giveItems: { type: "array", items: { type: "object", properties: { itemId: { type: "string" }, quantity: { type: "number", minimum: 1 } }, required: ["itemId", "quantity"] } },
          receiveItems: { type: "array", items: { type: "object", properties: { itemId: { type: "string" }, quantity: { type: "number", minimum: 1 } }, required: ["itemId", "quantity"] } },
        },
        required: [],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const terms = {
          giveGold: input.parameters.giveGold as number | undefined,
          receiveGold: input.parameters.receiveGold as number | undefined,
          giveItems: input.parameters.giveItems as Array<{ itemId: string; quantity: number }> | undefined,
          receiveItems: input.parameters.receiveItems as Array<{ itemId: string; quantity: number }> | undefined,
        };
        return buildTradeEvents(state, input.actorId, terms, input.targetIds[0]);
      },
    },
    {
      type: "attack",
      label: "攻击",
      description: "对目标发动普通攻击或技能攻击",
      parameterSchema: {
        type: "object",
        properties: { skillId: { type: "string" } },
        required: [],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state, random, rolls } = ctxOf(baseCtx);
        const targetId = input.targetIds[0];
        if (!targetId) throw new Error("缺少攻击目标");
        const skillId = input.parameters.skillId as string | undefined;
        const skill = skillId ? state.world.skills.find((s) => s.id === skillId) : undefined;
        if (skillId && !skill) throw new Error(`技能不存在：${skillId}`);
        const actor = state.characters.get(input.actorId);
        if (skill?.cost && actor) {
          const resource = skill.cost.resource;
          const current = resource === "mp" ? actor.mp : actor.stamina;
          const cost = typeof skill.cost.amount === "number" ? skill.cost.amount : 0;
          if (current < cost) throw new Error(`${resource === "mp" ? "魔力" : "体力"}不足`);
        }
        return resolveAttack(state, input.actorId, targetId, skill, random, rolls);
      },
    },
    {
      type: "flee_combat",
      label: "撤退",
      description: "尝试逃离战斗",
      parameterSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      execute(input, baseCtx): ProposedEvent[] {
        const combat = baseCtx.combat;
        return [
          {
            type: "COMBAT_ENDED",
            actorId: input.actorId,
            payload: {
              combatId: combat?.id ?? "",
              outcome: "fled",
              round: combat?.round ?? 0,
              survivors: combat?.participants.map((p) => p.characterId) ?? [input.actorId],
            },
            reason: "撤退",
            importance: "A",
          },
        ];
      },
    },
    {
      type: "grant_item",
      label: "系统给予物品",
      description: "系统/剧情给予物品（source=system）",
      parameterSchema: {
        type: "object",
        properties: { itemId: { type: "string" }, quantity: { type: "number", minimum: 1 }, reason: { type: "string" } },
        required: ["itemId", "quantity"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const itemId = requireParam(input.parameters, "itemId");
        const quantity = Number(input.parameters.quantity ?? 1);
        const reason = String(input.parameters.reason ?? "系统给予");
        return buildAcquireEvents(state, input.actorId, itemId, quantity, reason);
      },
    },
    {
      type: "investigate",
      label: "调查",
      description: "调查当前地点，推进 custom 目标（显式进度事件）",
      parameterSchema: {
        type: "object",
        properties: { questId: { type: "string" }, objectiveId: { type: "string" }, progress: { type: "number", minimum: 1 } },
        required: ["questId", "objectiveId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const quest = state.quests.get(requireParam(input.parameters, "questId"));
        if (!quest) throw new Error("任务不存在");
        const objective = quest.objectives.find((o) => o.objectiveId === requireParam(input.parameters, "objectiveId"));
        if (!objective) throw new Error("目标不存在");
        const progress = Number(input.parameters.progress ?? 1);
        return [
          {
            type: "QUEST_OBJECTIVE_PROGRESS",
            payload: { questId: quest.id, objectiveId: objective.objectiveId, current: Math.min(objective.current + progress, objective.required), required: objective.required },
            reason: "调查推进",
            importance: "B",
          },
        ];
      },
    },
    {
      type: "grant_gold",
      label: "系统给予货币",
      description: "系统/剧情给予货币（source=system）",
      parameterSchema: {
        type: "object",
        properties: { amount: { type: "number", minimum: 1 }, reason: { type: "string" } },
        required: ["amount"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        const currencyId = state.world.currencies[0]?.id ?? "gold";
        const balance = (actor?.currencies[currencyId] ?? 0) + Number(input.parameters.amount);
        return [
          {
            type: "GOLD_CHANGED",
            actorId: input.actorId,
            payload: { currencyId, delta: Number(input.parameters.amount), reason: String(input.parameters.reason ?? "系统给予"), balanceAfter: balance },
            reason: "系统给予货币",
            importance: "B",
          },
        ];
      },
    },
  ];
}

/** 背包数量查询（供 UI/测试） */
export function inventoryCount(state: GameState, characterId: string, itemId: string): number {
  return countInInventory(state.characters.get(characterId)!, itemId);
}

export { uuid };
