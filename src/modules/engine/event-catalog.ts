/**
 * 核心事件类型目录：type → payload Schema + 默认重要性 + 适用权限层级。
 * 插件注册的新事件类型走同一结构（event-type-registry）。
 */

import type { EventPermissionTier, GameEvent, Importance, JsonSchema } from "@/types";
import { MAX_ROLEPLAY_MESSAGE_LENGTH } from "@/config/engine-constants";
import { SKILL_EVENT_TYPES, SKILL_STATUS_EVENT_TYPES } from "./skill-events";
import { LOOT_EVENT_TYPES } from "./loot-events";

export interface EventTypeDefinition {
  type: string;
  description: string;
  payloadSchema: JsonSchema;
  importance: Importance;
  /** 该事件类型的默认权限层级（AI 提议时按此分级） */
  defaultTier: EventPermissionTier;
  /** 是否不可逆（玩家死亡、唯一物品永久丢失等） */
  irreversible?: boolean;
  /** 阶段六：仅系统/派生/作者操作发出的内部事件（AI 绝不得直接提议） */
  systemOnly?: boolean;
}

const object = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const num: JsonSchema = { type: "number" };
const str: JsonSchema = { type: "string" };
const bool: JsonSchema = { type: "boolean" };
const idStr: JsonSchema = { type: "string", description: "实体 ID" };
const idArray: JsonSchema = { type: "array", items: { type: "string" } };

export const CORE_EVENT_TYPES: EventTypeDefinition[] = [
  ...SKILL_EVENT_TYPES,
  ...SKILL_STATUS_EVENT_TYPES,
  ...LOOT_EVENT_TYPES,
  {
    type: "ROLEPLAY_TURN_RECORDED",
    description: "纯角色扮演对话归档",
    payloadSchema: object({ playerMessage: { type: "string", minLength: 1, maxLength: MAX_ROLEPLAY_MESSAGE_LENGTH } }, ["playerMessage"]),
    importance: "C",
    defaultTier: "restricted",
    systemOnly: true,
  },
  {
    type: "PLAYER_INTENT_DECLARED",
    description: "玩家声明尝试的行动；仅记录意图，不代表行动成功，不可由 AI 代写",
    payloadSchema: object({ intent: { type: "string", minLength: 1, maxLength: 1000 } }, ["intent"]),
    importance: "A",
    defaultTier: "restricted",
  },
  {
    type: "PRIVATE_SCENE_ENTERED",
    description: "玩家确认后与受邀 NPC 进入附近私人场景；其他人留在原处。玩家离开后不再限制进入。",
    payloadSchema: object({ newLocationId: idStr, fromLocationId: idStr, name: { type: "string", minLength: 1, maxLength: 30 }, participantId: idStr }, ["newLocationId", "fromLocationId", "name", "participantId"]),
    importance: "B",
    defaultTier: "restricted",
  },
  {
    type: "PLAYER_MOVED",
    description: "角色移动",
    payloadSchema: object({ fromLocationId: idStr, toLocationId: idStr, travelMinutes: num, followPartyIds: idArray }, ["fromLocationId", "toLocationId"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "POI_INTERACTED",
    description: "与地点内的兴趣点（POI）交互检定与结算",
    payloadSchema: object(
      {
        locationId: idStr,
        poiId: idStr,
        actionId: idStr,
        result: str,
        roll: num,
        dc: num,
        rewards: object({
          gold: num,
          items: { type: "array", items: object({ itemId: idStr, count: num }, ["itemId", "count"]) },
          experience: num,
          buffEffectId: str,
          knowledgeFactId: str,
        }),
      },
      ["locationId", "poiId", "actionId", "result"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "TRAVEL_ENCOUNTER_TRIGGERED",
    description: "路途行进中触发动态随机遭遇",
    payloadSchema: object(
      {
        fromLocationId: idStr,
        toLocationId: idStr,
        encounterType: str,
        dangerLevel: num,
        roll: num,
        threshold: num,
      },
      ["fromLocationId", "toLocationId", "encounterType"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "ITEM_ACQUIRED",
    description: "获得物品",
    payloadSchema: object({ itemId: idStr, quantity: num, instanceId: idStr, source: str, transferFrom: idStr }, ["itemId", "quantity"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "ITEM_REMOVED",
    description: "失去物品",
    payloadSchema: object({ itemId: idStr, quantity: num, instanceId: idStr, reason: str, transferTo: idStr }, ["itemId", "quantity"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "ITEM_CONSUMED",
    description: "消耗物品",
    payloadSchema: object({ itemId: idStr, instanceId: idStr, quantity: num, effect: str }, ["itemId"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "ITEM_CRAFTED",
    description: "通过配方消耗原材料与金币打造/合成新物品",
    payloadSchema: object(
      {
        recipeId: idStr,
        recipeName: str,
        actorId: idStr,
        costGold: num,
        inputMaterials: { type: "array", items: object({ itemId: idStr, count: num }, ["itemId", "count"]) },
        outputItems: { type: "array", items: object({ itemId: idStr, count: num }, ["itemId", "count"]) },
      },
      ["recipeId", "actorId"],
    ),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "SERVICE_FEE_PAID",
    description: "支付城镇设施或服务费用（如客栈住宿、向导师学习等）",
    payloadSchema: object(
      {
        serviceType: str,
        actorId: idStr,
        costGold: num,
        reason: str,
      },
      ["serviceType", "actorId", "costGold"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "ITEM_EQUIPPED",
    description: "装备物品",
    payloadSchema: object({ instanceId: idStr, itemId: idStr, slot: str }, ["instanceId", "itemId", "slot"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "ITEM_UNEQUIPPED",
    description: "卸下装备",
    payloadSchema: object({ instanceId: idStr, itemId: idStr, slot: str }, ["instanceId", "itemId", "slot"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "GOLD_CHANGED",
    description: "货币变化",
    payloadSchema: object({ currencyId: idStr, delta: num, reason: str, balanceAfter: num }, ["currencyId", "delta"]),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "DAMAGE_APPLIED",
    description: "受到伤害",
    payloadSchema: object({ targetId: idStr, amount: num, damageType: str, crit: { type: "boolean" }, hpAfter: num,
      defeatMode: { type: "string", enum: ["death", "incapacitated"] } }, ["targetId", "amount"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "CHARACTER_HEALED",
    description: "恢复生命",
    payloadSchema: object({ targetId: idStr, amount: num, hpAfter: num }, ["targetId", "amount"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "RESOURCE_RESTORED",
    description: "恢复魔力/体力",
    payloadSchema: object({ targetId: idStr, resource: str, amount: num }, ["targetId", "resource", "amount"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "CHARACTER_DIED",
    description: "角色死亡（不可逆）",
    payloadSchema: object({ characterId: idStr, cause: str, locationId: idStr }, ["characterId", "cause"]),
    importance: "S",
    defaultTier: "restricted",
    irreversible: true,
  },
  {
    type: "CHARACTER_INCAPACITATED",
    description: "角色被击倒，保持存活",
    payloadSchema: object({ characterId: idStr, cause: str, locationId: idStr }, ["characterId", "cause"]),
    importance: "A", defaultTier: "restricted",
  },
  {
    type: "CHARACTER_RECOVERED",
    description: "战斗结束后被击倒角色恢复少量生命并可行动",
    payloadSchema: object({ characterId: idStr, hp: { type: "integer", minimum: 1 } }, ["characterId", "hp"]),
    importance: "B", defaultTier: "restricted",
  },
  {
    type: "QUEST_ACCEPTED",
    description: "接受任务",
    payloadSchema: object({ questId: idStr, acceptedAtTurn: { type: "integer", minimum: 0 }, expiresAtTurn: { type: "integer", minimum: 0 }, restarted: bool }, ["questId"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "QUEST_STAGE_CHANGED",
    description: "任务阶段变化",
    payloadSchema: object({ questId: idStr, fromStage: num, toStage: num }, ["questId", "toStage"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "QUEST_OBJECTIVE_PROGRESS",
    description: "任务目标进度",
    payloadSchema: object({ questId: idStr, objectiveId: str, current: num, required: num }, ["questId", "objectiveId", "current"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "QUEST_COMPLETED",
    description: "任务完成",
    payloadSchema: object({ questId: idStr }, ["questId"]),
    importance: "S",
    defaultTier: "conditional",
  },
  {
    type: "QUEST_FAILED",
    description: "任务失败",
    payloadSchema: object({ questId: idStr, reason: str }, ["questId"]),
    importance: "S",
    defaultTier: "conditional",
  },
  {
    type: "QUEST_ABANDONED",
    description: "放弃任务",
    payloadSchema: object({ questId: idStr }, ["questId"]),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "QUEST_ADDED",
    description:
      "随剧情或突发事件动态新增一个支线任务/突发委托/悬赏令。" +
      "必须给出唯一 questId、标题 title（≤30 字）、描述 description（≤400 字）；" +
      "可选 category（side/emergent/bounty）、issuerNpcId、targetLocationId、rewards 与 stages/objectives。" +
      "新增后默认为 confirm 待确认权限，经玩家确认后激活并进入任务追踪。",
    payloadSchema: object(
      {
        questId: idStr,
        title: str,
        description: str,
        category: str,
        issuerNpcId: idStr,
        targetLocationId: idStr,
        rewards: { type: "object", additionalProperties: true },
        stages: { type: "array" },
        objectives: { type: "array" },
        definition: { type: "object", additionalProperties: true },
      },
      ["questId", "title", "description"],
    ),
    importance: "A",
    defaultTier: "confirm",
  },
  {
    type: "ITEM_DURABILITY_CHANGED",
    description: "物品耐久变动（战斗使用、受击磨损或日常消耗）",
    payloadSchema: object(
      {
        itemInstanceId: str,
        durabilityBefore: num,
        durabilityAfter: num,
        reason: str,
      },
      ["itemInstanceId", "durabilityBefore", "durabilityAfter"],
    ),
    importance: "C",
    defaultTier: "auto",
  },
  {
    type: "ITEM_REPAIRED",
    description: "在铁匠铺修缮装备，恢复耐久度并支付修理费用",
    payloadSchema: object(
      {
        characterId: idStr,
        itemInstanceId: str,
        goldPaid: num,
        durabilityRestored: num,
      },
      ["characterId", "itemInstanceId", "goldPaid", "durabilityRestored"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "TALENT_ALLOCATED",
    description: "角色分配进阶天赋点，解锁天赋专精特性",
    payloadSchema: object(
      {
        characterId: idStr,
        talentId: str,
        unspentRemaining: num,
      },
      ["characterId", "talentId"],
    ),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "ELEMENTAL_REACTION_OCCURRED",
    description: "战斗中异种元素碰撞触发连锁反应（爆燃、感电、碎裂、深度冻结）",
    payloadSchema: object(
      {
        combatId: idStr,
        targetId: idStr,
        reactionType: str,
        sourceElements: { type: "array", items: { type: "string" } },
        bonusDamage: num,
        appliedStatus: str,
      },
      ["combatId", "targetId", "reactionType"],
    ),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "REACTIVE_PASSIVE_TRIGGERED",
    description: "受击、闪避、濒死或暴击时触发反应式被动技能特技",
    payloadSchema: object(
      {
        combatId: idStr,
        characterId: idStr,
        triggerHook: str,
        passiveSkillId: str,
        effectDetail: str,
      },
      ["combatId", "characterId", "triggerHook", "passiveSkillId"],
    ),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "NPC_ADDED",
    description:
      "随剧情新增一名 NPC（路边商贩、临时同伴、传闻中的人物、刚遇见的幸存者等）。" +
      "必须给出唯一 id、名称（≤20 字）、描述（≤200 字，身份与当前处境）、所在地点 locationId（必须是已有地点）；" +
      "可选 personality（个性提示词，≤200 字）、level（1-10）、factionId（已有阵营）、isCompanion（是否当场入队）。" +
      "新增的角色与名册角色一样是独立角色，有自己的好感度与记忆。",
    payloadSchema: object(
      {
        newNpcId: idStr,
        name: str,
        description: str,
        personality: str,
        locationId: idStr,
        level: num,
        factionId: idStr,
        isCompanion: bool,
        reason: str,
      },
      ["newNpcId", "name", "description", "locationId"],
    ),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "ITEM_ADDED",
    description:
      "随剧情新增一种物品定义（拾荒得来的零件、任务道具、临时武器、可交易货物等）。" +
      "必须给出唯一 itemId、名称（≤30 字）、描述（≤300 字）；可选 category（分类名，如 材料/工具/食物/武器）、" +
      "rarity（common/uncommon/rare/epic/legendary）、consumable（是否消耗品）。" +
      "新增后可用 ITEM_ACQUIRED 把实例发到角色背包。",
    payloadSchema: object(
      {
        itemId: idStr,
        name: str,
        description: str,
        category: str,
        rarity: str,
        consumable: bool,
        reason: str,
      },
      ["itemId", "name", "description"],
    ),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "COMBAT_STARTED",
    description: "战斗开始（由引擎在进入回合制战斗时发出，AI 不得提议）",
    payloadSchema: object({ combatId: idStr, participants: idArray, round: num, mode: str }, ["participants"]),
    importance: "A",
    defaultTier: "restricted",
  },
  {
    type: "COMBAT_ENDED",
    description: "战斗结束（胜负/撤退；由引擎判定后发出，AI 不得提议）",
    payloadSchema: object({ combatId: idStr, outcome: str, round: num, survivors: idArray }, ["outcome"]),
    importance: "A",
    defaultTier: "restricted",
  },
  {
    type: "COMBAT_SESSION_UPDATED",
    description: "引擎保存战斗回合与随机状态，刷新后继续；AI 不得提议",
    payloadSchema: object({ session: { type: "object", additionalProperties: true }, randomState: num }, ["session", "randomState"]),
    importance: "C",
    defaultTier: "restricted",
  },
  {
    type: "COMBAT_ACTION_TAKEN",
    description: "回合制战斗中的一次行动记录（攻击/防御/使用物品/撤退），只作日志与叙述依据，不改变状态",
    payloadSchema: object(
      { combatId: idStr, round: num, actorId: idStr, action: str, targetId: idStr, detail: str },
      ["round", "actorId", "action"],
    ),
    importance: "C",
    defaultTier: "restricted",
  },
  {
    type: "COMBAT_POSTURE_CHANGED",
    description: "战斗实体架势值变化与失衡状态判定",
    payloadSchema: object(
      {
        combatId: idStr,
        targetId: idStr,
        postureBefore: num,
        postureAfter: num,
        isStaggered: bool,
      },
      ["combatId", "targetId", "postureAfter", "isStaggered"],
    ),
    importance: "B",
    defaultTier: "restricted",
  },
  {
    type: "COMPANION_RECRUITED",
    description:
      "招募队友：让一个在场且存活的 NPC 加入玩家队伍（随玩家移动、参与战斗、可被召唤到身边）。" +
      "**如何招募由世界设定决定**（付报酬、交换条件、救命之恩、驯服、激活契约等），reason 里写清入队理由；" +
      "加入后该角色仍保留自己的属性与好感度，队伍关系不等于所有权。",
    payloadSchema: object({ characterId: idStr, role: str, reason: str }, ["characterId"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "NPC_MOVED",
    description: "NPC 离开当前地点或移至另一处相连地点；位置变化经规则引擎校验后记录",
    payloadSchema: object({ characterId: idStr, fromLocationId: idStr, toLocationId: idStr, reason: str }, ["characterId", "fromLocationId", "toLocationId", "reason"]),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "COMPANION_DISMISSED",
    description: "队友离队：从队伍中移除（离开、散伙、被赶走、契约终止等），reason 里写清原因。",
    payloadSchema: object({ characterId: idStr, reason: str }, ["characterId"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "COMPANION_SUMMONED",
    description:
      "召唤随从：把队伍成员唤到玩家身边（其所在地点变为玩家所在地点）。" +
      "**表现形式必须贴合世界设定**：无超自然力量的世界走呼喊/哨声/传讯/信号弹/宠物呼唤/机械召唤，允许超自然的世界才可用法术或仪式；" +
      "mode 写清这次是怎么召唤的，minutes 为集结所需时间（1-240，用于时间推进）。",
    payloadSchema: object({ characterId: idStr, mode: str, minutes: num, reason: str }, ["characterId"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "LOCATION_ADDED",
    description:
      "随剧情新增一个地点（叙事推进到未知区域、临时场所、NPC 据点时使用）。" +
      "必须给出唯一的新地点 id、名称（≤30 字）、描述（≤400 字）、类型（town/wilderness/dungeon/interior/special）、" +
      "危险度 0-10、以及连接起点 fromLocationId（必须是已有地点 id，通常为玩家当前所在地点）、通行分钟 travelMinutes（1-1440）；" +
      "bidirectional 缺省为 true（双向连通）。新地点一经落地即出现在地图上并可直接前往。",
    payloadSchema: object(
      {
        newLocationId: idStr,
        name: str,
        description: str,
        type: str,
        dangerLevel: num,
        fromLocationId: idStr,
        travelMinutes: num,
        bidirectional: bool,
        reason: str,
      },
      ["newLocationId", "name", "description", "type", "dangerLevel", "fromLocationId", "travelMinutes"],
    ),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "QUEST_UNLOCKED",
    description: "任务解锁（前置任务完成，locked → available）",
    payloadSchema: object({ questId: idStr }, ["questId"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "WEEKLY_QUESTS_ROLLED",
    systemOnly: true,
    description: "周任务刷新完成（weeklyWeekIndex 幂等标记）",
    payloadSchema: object(
      { weekIndex: num, fromWeekIndex: num, expiresAtWorldTime: num, questIds: idArray, expiredIds: idArray },
      ["weekIndex", "fromWeekIndex", "expiresAtWorldTime", "questIds", "expiredIds"],
    ),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "WEEKLY_QUEST_ASSIGNED",
    systemOnly: true,
    description: "周任务自动接取（definition 为内联定义快照，随事件固化）",
    payloadSchema: object(
      {
        questId: idStr,
        weekIndex: num,
        expiresAtWorldTime: num,
        // 宽松 object：定义快照结构由归约器消费；无 properties 的 object 只校验「是对象」，
        // 显式 additionalProperties: true 保证额外字段不被拒（schema 校验器仅在 === false 时拒绝）
        definition: { type: "object", additionalProperties: true },
      },
      ["questId", "weekIndex", "expiresAtWorldTime", "definition"],
    ),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "WEEKLY_QUEST_EXPIRED",
    description: "周任务到期作废（active → abandoned，不惩罚）",
    payloadSchema: object({ questId: idStr, weekIndex: num, reason: str }, ["questId", "weekIndex", "reason"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "RELATION_CHANGED",
    description: "关系变化",
    payloadSchema: object({ subjectId: idStr, targetId: idStr, dimension: str, delta: num, valueAfter: num }, ["subjectId", "targetId", "dimension", "delta"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "FAVORABILITY_CHANGED",
    description: "好感度变化（由 AI 对话专用输出字段 favorDelta 转译，或规则派生）",
    payloadSchema: object({ subjectId: idStr, targetId: idStr, delta: num, valueAfter: num, reason: str }, ["subjectId", "targetId", "delta"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "FACTION_REPUTATION_CHANGED",
    description: "阵营声望变化",
    payloadSchema: object({ factionId: idStr, delta: num, valueAfter: num }, ["factionId", "delta"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "WORLD_TIME_ADVANCED",
    description: "世界时间推进",
    payloadSchema: object({ from: num, to: num, minutes: num, reason: str }, ["from", "to", "minutes"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "EXPERIENCE_GAINED",
    description: "获得经验",
    payloadSchema: object({ characterId: idStr, amount: num, totalAfter: num }, ["characterId", "amount"]),
    importance: "B",
    defaultTier: "auto",
  },
  {
    type: "LEVEL_UP",
    description: "升级",
    payloadSchema: object({ characterId: idStr, fromLevel: num, toLevel: num }, ["characterId", "toLevel"]),
    importance: "A",
    defaultTier: "auto",
  },
  {
    type: "ATTRIBUTE_POINTS_ALLOCATED",
    description: "分配升级获得的自由属性点，提升基础属性",
    payloadSchema: object(
      {
        characterId: idStr,
        allocations: { type: "object", additionalProperties: true },
        unspentRemaining: num,
      },
      ["characterId", "allocations"],
    ),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "NPC_OPINION_SHIFTED",
    description: "NPC 之间或 NPC 对角色的评价与好感关系演化",
    payloadSchema: object(
      {
        fromNpcId: idStr,
        toTargetId: idStr,
        delta: num,
        currentTrust: num,
        reason: str,
      },
      ["fromNpcId", "toTargetId", "delta"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "NPC_LEARNED_FACT",
    description: "NPC 获知事实（知识来源可追溯）",
    payloadSchema: object({ npcId: idStr, factId: str, sourceEventId: idStr, knowledgeKind: str }, ["npcId", "factId", "sourceEventId"]),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "CHARACTER_TALKED",
    description: "与角色交谈（推进对话类目标；附带小幅信任提升）",
    payloadSchema: object({ characterId: idStr, topic: str, message: str }, ["characterId"]),
    importance: "C",
    defaultTier: "auto",
  },
  {
    type: "CHARACTER_SPAWNED",
    description: "角色进入世界（玩家创建/NPC 生成）",
    payloadSchema: object(
      {
        character: {
          type: "object",
          properties: {
            id: idStr,
            kind: { type: "string", enum: ["player", "npc"] },
            name: str,
            locationId: idStr,
          },
          required: ["id", "kind", "name", "locationId"],
        },
      },
      ["character"],
    ),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "CHARACTER_REVIVED",
    description: "角色复活（仅规则明确允许时）",
    payloadSchema: object({ characterId: idStr }, ["characterId"]),
    importance: "S",
    defaultTier: "restricted",
    irreversible: true,
  },
  {
    type: "PROMISE_MADE",
    description: "作出承诺（不可逆）",
    payloadSchema: object(
      {
        promiseId: idStr,
        npcId: idStr,
        description: str,
        dueBy: num,
        triggerKind: str,
        triggerTargetId: idStr,
        triggerRequired: num,
        rewardGold: num,
        rewardItems: {
          type: "array",
          items: {
            type: "object",
            properties: { itemId: { type: "string" }, quantity: { type: "number" } },
            required: ["itemId", "quantity"],
            additionalProperties: false,
          },
        },
      },
      ["promiseId", "npcId", "description"],
    ),
    importance: "S",
    defaultTier: "restricted",
    irreversible: true,
  },
  {
    type: "PROMISE_FULFILLED",
    systemOnly: true,
    description: "兑现承诺",
    payloadSchema: object({ promiseId: idStr, npcId: idStr, rewardGranted: bool }, ["promiseId"]),
    importance: "S",
    defaultTier: "restricted",
  },
  {
    type: "PROMISE_BROKEN",
    systemOnly: true,
    description: "违背承诺",
    payloadSchema: object({ promiseId: idStr, npcId: idStr }, ["promiseId"]),
    importance: "S",
    defaultTier: "restricted",
  },
  {
    type: "RULESET_CHANGED",
    systemOnly: true,
    description: "规则集变更",
    payloadSchema: object({ fromVersion: num, toVersion: num, changedBy: str, diffSummary: str }, ["fromVersion", "toVersion"]),
    importance: "S",
    defaultTier: "restricted",
  },
  {
    type: "ENDING_TRIGGERED",
    description: "抵达结局（不可逆）",
    payloadSchema: object({ endingId: idStr }, ["endingId"]),
    importance: "S",
    defaultTier: "restricted",
    irreversible: true,
  },
  {
    type: "FACTION_WAR_DECLARED",
    description: "势力敌意破裂，爆发阵营战争",
    payloadSchema: object(
      { factionAId: idStr, factionBId: idStr, reason: str, battlegroundLocationId: idStr },
      ["factionAId", "factionBId", "reason"],
    ),
    importance: "S",
    defaultTier: "confirm",
  },
  {
    type: "LOCATION_STATE_CHANGED",
    description: "城镇与据点宏观状态剧变（封锁/被围/废墟/繁荣）",
    payloadSchema: object(
      { locationId: idStr, previousState: str, newState: str, reason: str, priceMultiplier: num, travelTimeMultiplier: num },
      ["locationId", "newState"],
    ),
    importance: "A",
    defaultTier: "conditional",
  },
  {
    type: "NPC_RELOCATED",
    description: "NPC 因战乱灾荒逃难迁徙或任务调动",
    payloadSchema: object(
      { characterId: idStr, fromLocationId: idStr, toLocationId: idStr, reason: str },
      ["characterId", "toLocationId"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
  {
    type: "RUMOR_SPREAD",
    description: "流言沿商路网络向相邻地点涟漪扩散传播",
    payloadSchema: object(
      {
        factId: str,
        fromLocationId: idStr,
        toLocationId: idStr,
        sourceEventId: idStr,
        topic: str,
        claim: str,
      },
      ["factId", "fromLocationId", "toLocationId"],
    ),
    importance: "B",
    defaultTier: "conditional",
  },
];

export function findCoreEventType(type: string): EventTypeDefinition | undefined {
  return CORE_EVENT_TYPES.find((e) => e.type === type);
}

/** 事件的权限层级判定（核心目录优先，未登记类型按 restricted 处理） */
export function eventTierOf(event: Pick<GameEvent, "type" | "payload">): EventPermissionTier {
  const def = findCoreEventType(event.type);
  return def?.defaultTier ?? "restricted";
}

/** 判定某个事件类型是否仅允许系统/引擎内部发出（AI 提议拦截依据） */
export function isSystemOnlyEvent(type: string): boolean {
  const def = findCoreEventType(type);
  return def?.systemOnly === true;
}
