/**
 * 核心行动类型：移动/交谈/休息/使用物品/装备/卸下/接受任务/交易/攻击/战斗行动。
 * 每个 execute 都是纯函数：读 ctx、产出 ProposedEvent[]。
 */

import { uuid } from "@/db/uuid";
import { buildNegotiatedTradeEvents } from "./negotiated-trade";
import type { TradeDeal } from "@/types/trade";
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
import { evaluateCondition, questDefinitionOf } from "./quest-engine";
import { SeedableRandom } from "./random-source";
import { DIALOGUE_TRUST_CEILING, TRUST_PER_DIALOGUE } from "./favorability";
import { freeformAttemptAction, requirePresentNpcTargets } from "./freeform-action";
import { privateSceneBlocksEntry } from "./private-scene";
import { buildInitialSkillLearningEvents, buildSkillEvents, buildSkillTrainingEvents } from "./skill-engine";

/** 招募队友带来的信任提升（与对话同源：关系只能由事件推进；上限共用 DIALOGUE_TRUST_CEILING） */
const RECRUIT_TRUST_GAIN = 2;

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
    freeformAttemptAction,
    {
      type: "use_skill", label: "使用技能", description: "施放已学主动技能，结算消耗、冷却和效果",
      parameterSchema: { type: "object", properties: { skillId: { type: "string", minLength: 1 } }, required: ["skillId"], additionalProperties: false },
      execute(input, baseCtx): ProposedEvent[] {
        const { state, random, rolls } = ctxOf(baseCtx);
        if (input.targetIds.length > 1) throw new Error("主动技能只能选择一个目标");
        return buildSkillEvents(state, input.actorId, requireParam(input.parameters, "skillId"), input.targetIds[0], random, rolls, baseCtx.combat);
      },
    },
    {
      type: "train_skill", label: "训练技能", description: "学习或提升世界作者开放自由训练的技能，消耗一次行动",
      parameterSchema: { type: "object", properties: { skillId: { type: "string", minLength: 1 } }, required: ["skillId"], additionalProperties: false },
      execute(input, baseCtx): ProposedEvent[] {
        return buildSkillTrainingEvents(stateOf(baseCtx), input.actorId, requireParam(input.parameters, "skillId"));
      },
    },
    {
      type: "learn_initial_skills", label: "领取初始技能", description: "旧角色领取作者显式配置的初始技能，不推进回合",
      parameterSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
      execute(input, baseCtx): ProposedEvent[] {
        return buildInitialSkillLearningEvents(stateOf(baseCtx), input.actorId);
      },
    },
    {
      type: "private_scene", label: "一起去附近的私人场所", description: "与一位在场人物进入附近场所，其他人留在原处",
      parameterSchema: { type: "object", properties: { name: { type: "string", minLength: 1, maxLength: 30 } }, required: ["name"], additionalProperties: false },
      execute(input, baseCtx): ProposedEvent[] {
        const state = stateOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor || actor.kind !== "player") throw new Error("只有玩家能发起私人同行");
        if (input.targetIds.length !== 1) throw new Error("请指定一位在场同行人物");
        requirePresentNpcTargets(input, state);
        const name = requireParam(input.parameters, "name").trim();
        if (!name || name.length > 30) throw new Error("场所名称需为 1–30 字");
        const newLocationId = `room-${uuid()}`;
        return [
          { type: "PRIVATE_SCENE_ENTERED", actorId: actor.id, targetIds: [input.targetIds[0]], payload: {
            newLocationId, fromLocationId: actor.locationId, participantId: input.targetIds[0], name,
          }, reason: "玩家确认与人物单独前往附近场所", importance: "B" },
          ...buildTimeAdvanceEvents(state, 1, "前往附近场所"),
        ];
      },
    },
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
        const privateScene = state.world.locations.find((location) => location.id === actor.locationId)?.privateScene;
        // 离开私人场景时，只带同处一室的队友；原地等候的队友不会被传送。
        const followPartyIds = privateScene ? state.party.filter((id) => {
          const member = state.characters.get(id);
          return member?.alive && member.locationId === actor.locationId;
        }) : undefined;
        const destination = state.world.locations.find((location) => location.id === to);
        const invited = privateScene && to === privateScene.originId ? privateScene.participantIds
          .map((id) => state.characters.get(id))
          .filter((npc) => npc?.kind === "npc" && npc.alive && npc.locationId === actor.locationId && !state.party.includes(npc.id)
            && (destination?.enterConditions ?? []).every((condition) => evaluateCondition(condition, state, npc.id))) : [];
        const invitedMoves: ProposedEvent[] = invited.map((npc) => ({
          type: "NPC_MOVED", actorId: input.actorId, targetIds: [npc!.id],
          payload: { characterId: npc!.id, fromLocationId: actor.locationId, toLocationId: to, reason: "一同返回" },
          reason: "一同返回", importance: "B",
        }));
        return [
          ...invitedMoves,
          {
            type: "PLAYER_MOVED",
            actorId: input.actorId,
            payload: { fromLocationId: actor.locationId, toLocationId: to, travelMinutes: minutes, ...(followPartyIds ? { followPartyIds } : {}) },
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
        requirePresentNpcTargets(input, state);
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
        if (quest.status === "completed" && !questDefinitionOf(state, quest)?.repeatable) {
          throw new Error("该任务不可重复接受");
        }
        return [{ type: "QUEST_ACCEPTED", payload: { questId: quest.id }, reason: "玩家接受任务", importance: "A" }];
      },
    },
    {
      type: "negotiated_trade",
      label: "协商交易",
      description: "一次性结算协商交易的所有条款",
      parameterSchema: {
        type: "object",
        properties: {
          terms: { type: "object", properties: {
            giveGold: { type: "integer", minimum: 0 }, receiveGold: { type: "integer", minimum: 0 },
            giveItems: { type: "array", items: { type: "object", properties: { itemId: { type: "string", minLength: 1 }, quantity: { type: "integer", minimum: 1 } }, required: ["itemId", "quantity"], additionalProperties: false } },
            receiveItems: { type: "array", items: { type: "object", properties: { itemId: { type: "string", minLength: 1 }, quantity: { type: "integer", minimum: 1 } }, required: ["itemId", "quantity"], additionalProperties: false } },
            giveCharacters: { type: "array", items: { type: "string", minLength: 1 } }, receiveCharacters: { type: "array", items: { type: "string", minLength: 1 } },
          }, required: [], additionalProperties: false },
          promise: { type: "object", properties: {
            description: { type: "string", minLength: 1, maxLength: 120 }, rewardGold: { type: "integer", minimum: 0 },
            rewardItems: { type: "array", items: { type: "object", properties: { itemId: { type: "string", minLength: 1 }, quantity: { type: "integer", minimum: 1 } }, required: ["itemId", "quantity"], additionalProperties: false } },
            trigger: { type: "object", properties: { kind: { type: "string", enum: ["reach", "talk", "kill", "collect"] }, targetId: { type: "string", minLength: 1 }, required: { type: "integer", minimum: 1 } }, required: ["kind", "targetId"], additionalProperties: false },
          }, required: ["description", "trigger"], additionalProperties: false },
          itemDraft: { type: "object", properties: { itemId: { type: "string" }, name: { type: "string" }, description: { type: "string" }, category: { type: "string" }, rarity: { type: "string" }, consumable: { type: "boolean" } }, required: ["itemId", "name", "description"], additionalProperties: false },
          characterDraft: { type: "object", properties: { newNpcId: { type: "string" }, name: { type: "string" }, description: { type: "string" }, personality: { type: "string" }, level: { type: "integer" } }, required: ["newNpcId", "name", "description"], additionalProperties: false },
        }, required: ["terms"], additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        if (input.targetIds.length !== 1) throw new Error("必须指定一名交易对象");
        return buildNegotiatedTradeEvents(ctxOf(baseCtx).state, input.actorId, input.targetIds[0], input.parameters as unknown as Pick<TradeDeal, "terms" | "promise" | "itemDraft" | "characterDraft">);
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
        if (skillId) {
          if (input.targetIds.length > 1) throw new Error("主动技能只能选择一个目标");
          return buildSkillEvents(state, input.actorId, skillId, targetId, random, rolls, baseCtx.combat);
        }
        return resolveAttack(state, input.actorId, targetId, undefined, random, rolls);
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
      type: "recruit_companion",
      label: "招募队友",
      description: "让同地点且存活的 NPC 加入队伍（随你移动、参与战斗、可被召唤到身边）",
      parameterSchema: {
        type: "object",
        properties: {
          characterId: { type: "string" },
          role: { type: "string", maxLength: 20 },
          persuade: { type: "boolean" },
        },
        required: ["characterId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        const target = state.characters.get(requireParam(input.parameters, "characterId"));
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        if (!target) throw new Error("招募对象不存在");
        if (target.id === actor.id) throw new Error("不能招募自己");
        if (!target.alive) throw new Error(`${target.name} 已死亡，无法加入`);
        if (target.locationId !== actor.locationId) throw new Error(`${target.name} 不在当前地点（先去找他）`);
        if (state.party.includes(target.id)) throw new Error(`${target.name} 已在队伍中`);
        if (state.party.length >= 8) throw new Error("队伍成员已达到上限（8人），无法招募更多队友");

        // 社交意愿与好感度门禁（好感度/信任度门槛与说服机制）
        const npcDef = state.world.npcs?.find((n) => n.id === target.id);
        const rel = target.relationships[actor.id];
        const hostility = rel?.dimensions?.hostility ?? 0;
        const trust = rel?.dimensions?.trust ?? 0;
        const favorability = rel?.favorability ?? 0;

        const maxHostility = npcDef?.recruitment?.maxHostility ?? 20;
        if (hostility > maxHostility) {
          throw new Error(npcDef?.recruitment?.rejectionMessage ?? `${target.name} 对你心存敌意（敌意度 ${hostility}），拒绝与你同行`);
        }

        const minFavor = npcDef?.recruitment?.minFavorability;
        const minTrust = npcDef?.recruitment?.minTrust;

        const favorDeficit = minFavor !== undefined && favorability < minFavor;
        const trustDeficit = minTrust !== undefined && trust < minTrust;

        if (favorDeficit || trustDeficit) {
          const isPersuading = input.parameters.persuade === true;
          // 说服机制：若玩家具有高声望（respect >= 15）或等级超出目标 2 级以上，可破格说服入队
          const canPersuade = (rel?.dimensions?.respect ?? 0) >= 15 || actor.level >= (target.level ?? 1) + 2;
          if (isPersuading && canPersuade) {
            // 说服成功，破格接纳
          } else if (isPersuading) {
            const reason = favorDeficit
              ? `好感度需达到 ${minFavor}（当前 ${favorability}）`
              : `信任度需达到 ${minTrust}（当前 ${trust}）`;
            throw new Error(npcDef?.recruitment?.rejectionMessage ?? `${target.name} 对你心存保留（${reason}），你的说服未能奏效`);
          } else {
            const reason = favorDeficit
              ? `好感度需达到 ${minFavor}（当前 ${favorability}）`
              : `信任度需达到 ${minTrust}（当前 ${trust}）`;
            throw new Error(npcDef?.recruitment?.rejectionMessage ?? `${target.name} 对你尚不够熟悉（${reason}），暂时不愿加入队伍`);
          }
        } else {
          // 未显式配置门槛但关系极度恶化（负好感或极度不信任）时的保底拒绝
          if (rel && rel.favorability !== undefined && rel.favorability < -10) {
            throw new Error(`${target.name} 与你关系冷淡（好感度 ${rel.favorability}），拒绝加入队伍`);
          }
          if (rel && rel.dimensions && rel.dimensions.trust < -10) {
            throw new Error(`${target.name} 对你缺乏信任，拒绝加入队伍`);
          }
        }

        const events: ProposedEvent[] = [
          {
            type: "COMPANION_RECRUITED",
            actorId: actor.id,
            targetIds: [target.id],
            payload: {
              characterId: target.id,
              role: String(input.parameters.role ?? ""),
              reason: "玩家招募",
            },
            reason: "招募队友",
            importance: "A",
          },
        ];
        // 并肩同行提升信任与好感
        const currentTrust = target.relationships[actor.id]?.dimensions?.trust ?? 0;
        if (currentTrust < DIALOGUE_TRUST_CEILING) {
          events.push({
            type: "RELATION_CHANGED",
            actorId: actor.id,
            targetIds: [target.id],
            payload: { subjectId: target.id, targetId: actor.id, dimension: "trust", delta: RECRUIT_TRUST_GAIN },
            reason: "并肩同行增进了信任",
            importance: "C",
          });
        }
        events.push({
          type: "FAVORABILITY_CHANGED",
          actorId: actor.id,
          targetIds: [target.id],
          payload: { subjectId: target.id, targetId: actor.id, delta: 5 },
          reason: "结为伙伴提升了好感",
          importance: "C",
        });
        return events;
      },
    },
    {
      type: "dismiss_companion",
      label: "队友离队",
      description: "让队伍成员离队（不改变其所在地点）",
      parameterSchema: {
        type: "object",
        properties: { characterId: { type: "string" }, reason: { type: "string", maxLength: 100 } },
        required: ["characterId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const target = state.characters.get(requireParam(input.parameters, "characterId"));
        if (!target) throw new Error("队友不存在");
        if (!state.party.includes(target.id)) throw new Error(`${target.name} 不在队伍中`);
        return [
          {
            type: "COMPANION_DISMISSED",
            actorId: actor.id,
            targetIds: [target.id],
            payload: { characterId: target.id, reason: String(input.parameters.reason ?? "玩家示意离队") },
            reason: "队友离队",
            importance: "B",
          },
        ];
      },
    },
    {
      type: "summon_companion",
      label: "召唤随从",
      description: "把队伍成员唤到身边；表现形式由世界观决定（呼喊、哨声、传讯、信号、宠物呼唤等）",
      parameterSchema: {
        type: "object",
        properties: {
          characterId: { type: "string" },
          minutes: { type: "number", minimum: 1, maximum: 240 },
          mode: { type: "string", maxLength: 100 },
        },
        required: ["characterId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const target = state.characters.get(requireParam(input.parameters, "characterId"));
        if (!target) throw new Error("随从不存在");
        if (!target.alive) throw new Error(`${target.name} 已死亡，无法响应召唤`);
        if (!state.party.includes(target.id)) throw new Error(`${target.name} 不在队伍中（先招募才能召唤）`);
        if (target.locationId === actor.locationId) throw new Error(`${target.name} 已在你身边`);
        if (privateSceneBlocksEntry(state, actor.locationId, target.id)) throw new Error("私人场景暂不允许其他人进入；离开后可召唤");
        const minutesRaw = Number(input.parameters.minutes ?? 15);
        const minutes = Number.isFinite(minutesRaw) ? Math.min(240, Math.max(1, Math.floor(minutesRaw))) : 15;
        const mode = String(input.parameters.mode ?? "");
        return [
          {
            type: "COMPANION_SUMMONED",
            actorId: actor.id,
            targetIds: [target.id],
            payload: { characterId: target.id, mode, minutes },
            reason: mode ? `召唤随从（${mode}）` : "召唤随从",
            importance: "B",
          },
          ...buildTimeAdvanceEvents(state, minutes, `等待 ${target.name} 赶来`),
        ];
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
