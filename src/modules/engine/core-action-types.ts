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

function hashSeed(id: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
  }
  return h;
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
      type: "allocate_attribute_points",
      label: "分配属性点",
      description: "分配升级获得的自由属性点，提升角色基础属性",
      parameterSchema: {
        type: "object",
        properties: {
          allocations: { type: "object", additionalProperties: true },
        },
        required: ["allocations"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const state = stateOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);

        const allocations = (input.parameters.allocations ?? {}) as Record<string, number>;
        let total = 0;
        const validAttrs = new Set(state.world.attributeDefinitions.map((d) => d.id));

        for (const [attr, points] of Object.entries(allocations)) {
          const p = Number(points);
          if (!Number.isInteger(p) || p < 1) throw new Error(`属性点分配数量必须为正整数：${attr}`);
          if (!validAttrs.has(attr)) throw new Error(`未知属性类型：${attr}`);
          total += p;
        }

        const available = actor.unspentAttributePoints ?? 0;
        if (total > available) {
          throw new Error(`可用属性点不足：需要 ${total} 点，剩余可用 ${available} 点`);
        }
        if (total === 0) {
          throw new Error("请至少分配 1 点属性点");
        }

        return [
          {
            type: "ATTRIBUTE_POINTS_ALLOCATED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: {
              characterId: actor.id,
              allocations,
              unspentRemaining: available - total,
            },
            reason: `分配 ${total} 点自由属性点`,
            importance: "A",
          },
        ];
      },
    },
    {
      type: "allocate_talent",
      label: "分配专精天赋",
      description: "消耗升级获得的专精天赋点，解锁天赋专精特性",
      parameterSchema: {
        type: "object",
        properties: {
          talentId: { type: "string", minLength: 1 },
        },
        required: ["talentId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const state = stateOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const talentId = requireParam(input.parameters, "talentId");
        const unspent = actor.unspentTalentPoints ?? 0;
        if (unspent < 1) {
          throw new Error(`可用专精天赋点不足（当前 ${unspent}，需要 1）`);
        }
        if (actor.talents?.includes(talentId)) {
          throw new Error(`已掌握该专精天赋：${talentId}`);
        }
        return [
          {
            type: "TALENT_ALLOCATED",
            actorId: input.actorId,
            targetIds: [input.actorId],
            payload: {
              characterId: input.actorId,
              talentId,
              unspentRemaining: unspent - 1,
            },
            reason: `解锁专精天赋「${talentId}」`,
            importance: "A",
          },
        ];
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
        const encounterEvents: ProposedEvent[] = [];
        if (actor.kind === "player" && (destination?.dangerLevel ?? 0) > 0) {
          const danger = destination!.dangerLevel;
          const threshold = Math.min(0.8, Math.max(0.05, 0.1 + danger * 0.08));
          const encounterRandom = new SeedableRandom(hashSeed(`${state.timelineId}_${state.lastEventSeq}_${to}`));
          const roll = encounterRandom.next();
          if (roll < threshold) {
            const types = ["ambush", "trader", "obstacle", "distressed"] as const;
            const chosen = types[Math.floor(encounterRandom.next() * types.length)];
            encounterEvents.push({
              type: "TRAVEL_ENCOUNTER_TRIGGERED",
              actorId: input.actorId,
              targetIds: [],
              payload: {
                fromLocationId: actor.locationId,
                toLocationId: to,
                encounterType: chosen,
                dangerLevel: danger,
                roll: Math.round(roll * 100) / 100,
                threshold: Math.round(threshold * 100) / 100,
              },
              reason: `路途遭遇（危险度 ${danger}）：触发 ${chosen}`,
              importance: "B",
            });
          }
        }
        return [
          ...invitedMoves,
          ...encounterEvents,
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
      type: "interact_poi",
      label: "探索场景交互",
      description: "与当前地点的兴趣点（宝箱/神殿/机关/采集等）交互并执行技能检定",
      parameterSchema: {
        type: "object",
        properties: {
          poiId: { type: "string", minLength: 1 },
          actionId: { type: "string", minLength: 1 },
        },
        required: ["poiId", "actionId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state, random } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const poiId = requireParam(input.parameters, "poiId");
        const actionId = requireParam(input.parameters, "actionId");

        const currentLocation = state.world.locations.find((l) => l.id === actor.locationId);
        if (!currentLocation) throw new Error(`当前地点不存在：${actor.locationId}`);
        const poi = currentLocation.pointsOfInterest?.find((p) => p.id === poiId);
        if (!poi) throw new Error(`当前地点未找到兴趣点：${poiId}`);
        const locationState = state.locationRuntime.get(currentLocation.id);
        if (poi.isDepleted || locationState?.depletedPoiIds?.includes(poiId)) {
          throw new Error(`该兴趣点已被耗尽或已开启：${poi.name}`);
        }

        const actionDef = poi.actions.find((a) => a.actionId === actionId);
        if (!actionDef) throw new Error(`未找到针对 ${poi.name} 的交互动作：${actionId}`);

        const events: ProposedEvent[] = [];
        if (actionDef.consumeItemId) {
          const count = countInInventory(actor, actionDef.consumeItemId);
          if (count < 1) throw new Error(`缺少必需物品：${actionDef.consumeItemId}`);
          events.push({
            type: "ITEM_REMOVED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: { itemId: actionDef.consumeItemId, quantity: 1, reason: `交互 ${poi.name} 消耗` },
            reason: `交互 ${poi.name} 消耗物品`,
            importance: "B",
          });
        }

        let isSuccess = true;
        let rollVal = 20;
        const dc = actionDef.dc ?? 10;
        if (actionDef.dc !== undefined && actionDef.dc > 0) {
          const d20 = Math.floor(random.next() * 20) + 1;
          const attrVal = actionDef.requiredAttribute ? (actor.finalAttributes[actionDef.requiredAttribute] ?? 0) : 0;
          rollVal = d20 + attrVal;
          isSuccess = rollVal >= dc;
        }

        if (isSuccess) {
          const rewards = actionDef.rewards;
          if (rewards?.gold && rewards.gold > 0) {
            const currencyId = state.world.currencies?.[0]?.id ?? "gold";
            const before = actor.currencies[currencyId] ?? 0;
            events.push({
              type: "GOLD_CHANGED",
              actorId: actor.id,
              targetIds: [actor.id],
              payload: { currencyId, delta: rewards.gold, balanceAfter: before + rewards.gold, reason: `探索 ${poi.name} 获得金币` },
              reason: `探索 ${poi.name} 获得金币`,
              importance: "B",
            });
          }
          if (rewards?.items && rewards.items.length > 0) {
            for (const item of rewards.items) {
              events.push({
                type: "ITEM_ACQUIRED",
                actorId: actor.id,
                targetIds: [actor.id],
                payload: { itemId: item.itemId, quantity: item.count, source: `poi:${poi.id}` },
                reason: `探索 ${poi.name} 获得物品`,
                importance: "B",
              });
            }
          }
          if (rewards?.experience && rewards.experience > 0) {
            events.push({
              type: "EXPERIENCE_GAINED",
              actorId: actor.id,
              targetIds: [actor.id],
              payload: { characterId: actor.id, amount: rewards.experience, totalAfter: actor.experience + rewards.experience },
              reason: `探索 ${poi.name} 获得经验`,
              importance: "B",
            });
          }
          events.push({
            type: "POI_INTERACTED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: {
              locationId: currentLocation.id,
              poiId: poi.id,
              actionId,
              result: "success",
              roll: rollVal,
              dc,
              rewards: rewards ? {
                gold: rewards.gold,
                items: rewards.items,
                experience: rewards.experience,
                buffEffectId: rewards.buffEffectId,
                knowledgeFactId: rewards.knowledgeFactId,
              } : undefined,
            },
            reason: `成功与 ${poi.name} 交互`,
            importance: "B",
          });
        } else {
          events.push({
            type: "POI_INTERACTED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: {
              locationId: currentLocation.id,
              poiId: poi.id,
              actionId,
              result: "failure",
              roll: rollVal,
              dc,
            },
            reason: `与 ${poi.name} 交互检定未通过（掷骰 ${rollVal} < DC ${dc}）`,
            importance: "B",
          });
        }

        events.push(...buildTimeAdvanceEvents(state, 5, `探索交互 ${poi.name}`));
        return events;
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
      type: "craft_item",
      label: "配方打造与合成",
      description: "依据已掌握或工坊提供的配方消耗原料与金币进行制造",
      parameterSchema: {
        type: "object",
        properties: {
          recipeId: { type: "string", minLength: 1 },
        },
        required: ["recipeId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const recipeId = requireParam(input.parameters, "recipeId");
        const recipe = (state.world.recipes ?? []).find((r) => r.id === recipeId);
        if (!recipe) throw new Error(`未找到配方：${recipeId}`);

        for (const mat of recipe.inputMaterials) {
          const count = countInInventory(actor, mat.itemId);
          if (count < mat.count) {
            const itemDef = state.world.items.find((i) => i.id === mat.itemId);
            throw new Error(`原料不足：${itemDef?.name ?? mat.itemId} 需要 ${mat.count}，拥有 ${count}`);
          }
        }

        const costGold = recipe.costGold ?? 0;
        const currencyId = state.world.currencies?.[0]?.id ?? "gold";
        const currentGold = actor.currencies[currencyId] ?? 0;
        if (costGold > 0 && currentGold < costGold) {
          throw new Error(`金币不足以支付打造费用：需要 ${costGold}，拥有 ${currentGold}`);
        }

        const events: ProposedEvent[] = [];
        for (const mat of recipe.inputMaterials) {
          events.push({
            type: "ITEM_REMOVED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: { itemId: mat.itemId, quantity: mat.count, reason: `制造 ${recipe.name} 消耗` },
            reason: `制造 ${recipe.name} 消耗原料`,
            importance: "B",
          });
        }

        if (costGold > 0) {
          events.push({
            type: "GOLD_CHANGED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: { currencyId, delta: -costGold, balanceAfter: currentGold - costGold, reason: `制造 ${recipe.name} 费用` },
            reason: `制造 ${recipe.name} 支付打造费`,
            importance: "B",
          });
        }

        for (const out of recipe.outputItems) {
          events.push({
            type: "ITEM_ACQUIRED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: { itemId: out.itemId, quantity: out.count, source: `recipe:${recipe.id}` },
            reason: `制造 ${recipe.name} 获得成品`,
            importance: "A",
          });
        }

        events.push({
          type: "ITEM_CRAFTED",
          actorId: actor.id,
          targetIds: [actor.id],
          payload: {
            recipeId: recipe.id,
            recipeName: recipe.name,
            actorId: actor.id,
            costGold,
            inputMaterials: recipe.inputMaterials,
            outputItems: recipe.outputItems,
          },
          reason: `成功制造 ${recipe.name}`,
          importance: "A",
        });

        events.push(...buildTimeAdvanceEvents(state, 15, `制造 ${recipe.name}`));
        return events;
      },
    },
    {
      type: "rest",
      label: "休息",
      description: "休息一段时间，恢复生命/魔力/体力（若在客栈住宿需支付服务金币并获得完全恢复）",
      parameterSchema: {
        type: "object",
        properties: {
          hours: { type: "number", minimum: 1, maximum: 24 },
          stayAtInn: { type: "boolean" },
        },
        required: ["hours"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const { state } = ctxOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const hours = Number(input.parameters.hours ?? 1);
        const minutes = Math.floor(hours * 60);
        const stayAtInn = Boolean(input.parameters.stayAtInn);

        const events: ProposedEvent[] = [];
        let healMultiplier = 0.3 * hours;

        if (stayAtInn) {
          const innCost = Math.max(5, hours * 5);
          const currencyId = state.world.currencies?.[0]?.id ?? "gold";
          const currentGold = actor.currencies[currencyId] ?? 0;
          if (currentGold < innCost) {
            throw new Error(`金币不足，无法支付客栈住宿费用：需要 ${innCost}，拥有 ${currentGold}`);
          }
          events.push({
            type: "SERVICE_FEE_PAID",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: {
              serviceType: "inn_stay",
              actorId: actor.id,
              costGold: innCost,
              reason: `客栈住宿 ${hours} 小时`,
            },
            reason: `支付客栈住宿费 ${innCost} 金币`,
            importance: "B",
          });
          events.push({
            type: "GOLD_CHANGED",
            actorId: actor.id,
            targetIds: [actor.id],
            payload: {
              currencyId,
              delta: -innCost,
              balanceAfter: currentGold - innCost,
              reason: `客栈住宿 ${hours} 小时`,
            },
            reason: `支付客栈住宿费`,
            importance: "B",
          });
          healMultiplier = 1.0;
        }

        events.push(...buildTimeAdvanceEvents(state, minutes, stayAtInn ? "客栈住宿" : "休息"));
        events.push(
          {
            type: "CHARACTER_HEALED",
            actorId: input.actorId,
            payload: { targetId: input.actorId, amount: Math.min(actor.maxHp, Math.floor(actor.maxHp * healMultiplier)), hpAfter: actor.maxHp },
            reason: stayAtInn ? "客栈安眠完全恢复" : "休息恢复",
            importance: "B",
          },
          {
            type: "RESOURCE_RESTORED",
            actorId: input.actorId,
            payload: { targetId: input.actorId, resource: "mp", amount: Math.min(actor.maxMp, Math.floor(actor.maxMp * healMultiplier)) },
            reason: stayAtInn ? "客栈安眠完全恢复" : "休息恢复",
            importance: "B",
          },
          {
            type: "RESOURCE_RESTORED",
            actorId: input.actorId,
            payload: { targetId: input.actorId, resource: "stamina", amount: Math.min(actor.maxStamina, Math.floor(actor.maxStamina * healMultiplier)) },
            reason: stayAtInn ? "客栈安眠完全恢复" : "休息恢复",
            importance: "B",
          },
        );
        return events;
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
      type: "repair_equipment",
      label: "修理装备",
      description: "在铁匠铺支付金币修理磨损的装备，恢复其耐久度",
      parameterSchema: {
        type: "object",
        properties: {
          itemInstanceId: { type: "string", minLength: 1 },
        },
        required: ["itemInstanceId"],
        additionalProperties: false,
      },
      execute(input, baseCtx): ProposedEvent[] {
        const state = stateOf(baseCtx);
        const actor = state.characters.get(input.actorId);
        if (!actor) throw new Error(`角色不存在：${input.actorId}`);
        const instanceId = requireParam(input.parameters, "itemInstanceId");
        const instance = state.itemInstances.get(instanceId);
        if (!instance) throw new Error(`物品实例不存在：${instanceId}`);
        if (instance.ownerId !== input.actorId) {
          throw new Error("无法修理非自身持有的装备");
        }
        const maxDurability = instance.maxDurability ?? 100;
        const currentDurability = instance.durability ?? maxDurability;
        const missing = maxDurability - currentDurability;
        if (missing <= 0) {
          throw new Error("装备完好无损，无需修理");
        }
        // 修理费用：每点耐久 1 金币，最低 5 金币
        const repairCost = Math.max(5, missing);
        const currencyId = state.world.currencies[0]?.id ?? "gold";
        const playerGold = actor.currencies[currencyId] ?? 0;
        if (playerGold < repairCost) {
          throw new Error(`修理金币不足（需要 ${repairCost}，当前 ${playerGold}）`);
        }

        return [
          {
            type: "GOLD_CHANGED",
            actorId: input.actorId,
            targetIds: [input.actorId],
            payload: { currencyId, delta: -repairCost },
            reason: `支付铁匠铺装备修理费 ${repairCost} G`,
            importance: "C",
          },
          {
            type: "ITEM_REPAIRED",
            actorId: input.actorId,
            targetIds: [input.actorId],
            payload: {
              characterId: input.actorId,
              itemInstanceId: instanceId,
              goldPaid: repairCost,
              durabilityRestored: missing,
            },
            reason: "铁匠铺修缮装备，耐久度完全恢复",
            importance: "B",
          },
        ];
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
