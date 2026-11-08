/**
 * AI 提议事件复核器（proposal-verifier）。
 *
 * 以**落地时刻的权威状态**为校验基准——AI 响应时的状态可能已经过期（玩家又走了几步、
 * 角色已死亡、物品已消耗），所以复核必须在落地前一刻重跑，不能拿 AI 响应时的快照作数。
 *
 * 复核强度与权限层级**解耦**：所有提议一律跑同一套完整复核
 * （引用存在性 → 载荷地点引用 → 角色可行动 → 类型级守卫 → 隐藏类禁令）。
 * 四级权限（auto / conditional / confirm / restricted）只决定**落地方式**
 * （自动落地 / 玩家确认 / 拒绝），不再降低复核强度——`auto` 层级里混有改权威状态的事件
 * （世界时间、等级、伤害、移动、任务进度），按层级降级会让类型守卫永远不可达
 * （见 docs/review-2026-10-18.md P0-1）。
 *
 * 失败隔离：复核失败只剔除单条（或超出上限的尾部）提议，绝不回滚玩家回合与叙事。
 */

import type { EventPermissionTier, ProposedEvent, TurnId } from "@/types";
import { isSystemOnlyEvent, eventTierOf } from "./event-catalog";
import { sha256Hex } from "@/db/checksum";

export const PROPOSAL_PERMISSION_TIERS: readonly EventPermissionTier[] = ["auto", "conditional", "confirm", "restricted"] as const;

export function classifyProposalTier(event: ProposedEvent): EventPermissionTier {
  return eventTierOf(event);
}
/**
 * 载荷领域引用键（按事件类型选取，避免同名字段在无关事件里被误判）：
 * - item：物品定义；instance：物品实例（装备/消耗必须指向真实实例，防「凭空造物」）；
 * - currency：货币定义；ending：结局定义。
 */
export const DOMAIN_REFERENCE_KEYS: Record<
  string,
  { item?: boolean; instance?: boolean; currency?: boolean; ending?: boolean }
> = {
  ITEM_ACQUIRED: { item: true },
  ITEM_REMOVED: { item: true },
  ITEM_CONSUMED: { item: true, instance: true },
  ITEM_EQUIPPED: { item: true, instance: true },
  ITEM_UNEQUIPPED: { item: true, instance: true },
  GOLD_CHANGED: { currency: true },
  ENDING_TRIGGERED: { ending: true },
};

/**
 * 引用存在性检查：actorId / targetIds / 载荷角色键 / 任务引用 / 领域引用（物品/实例/货币/结局）
 * 必须存在于权威状态。
 */
export function checkReferences(event: ProposedEvent, state: GameState): string | null {
  const ids = [event.actorId, ...(event.targetIds ?? [])].filter((x): x is string => Boolean(x));
  for (const id of ids) {
    if (!state.characters.has(id) && !state.world.locations.some((l) => l.id === id)) {
      return `引用了不存在的对象：${id}`;
    }
  }
  // 载荷中的角色 ID 引用（targetId 兼容地点引用）
  for (const key of ["characterId", "targetId", "npcId", "subjectId"]) {
    const value = event.payload[key];
    if (typeof value !== "string" || !value) continue;
    const isLocation = state.world.locations.some((l) => l.id === value);
    if (!state.characters.has(value) && !isLocation) {
      return `载荷引用了不存在的对象（${key}）：${value}`;
    }
  }
  // 任务引用（QUEST_ADDED 动态新增任务本身除外）
  const questId = event.payload.questId;
  if (event.type !== "QUEST_ADDED" && typeof questId === "string" && questId && !state.quests.has(questId)) {
    return `载荷引用了不存在的任务：${questId}`;
  }
  // 领域引用（按事件类型）
  const keys = DOMAIN_REFERENCE_KEYS[event.type];
  if (keys) {
    if (keys.item) {
      const itemId = String(event.payload.itemId ?? "");
      if (itemId && !state.world.items.some((i) => i.id === itemId)) {
        return `载荷引用了不存在的物品：${itemId}`;
      }
    }
    if (keys.instance) {
      const instanceId = String(event.payload.instanceId ?? "");
      if (instanceId && !state.itemInstances.has(instanceId)) {
        return `载荷引用了不存在的物品实例：${instanceId}`;
      }
    }
    if (keys.currency) {
      const currencyId = String(event.payload.currencyId ?? "");
      if (currencyId && !state.world.currencies.some((c) => c.id === currencyId)) {
        return `载荷引用了不存在的货币：${currencyId}`;
      }
    }
    if (keys.ending) {
      const endingId = String(event.payload.endingId ?? "");
      if (endingId && !state.world.endings.some((e) => e.id === endingId)) {
        return `载荷引用了不存在的结局：${endingId}`;
      }
    }
  }
  return null;
}
import { stableStringify } from "@/utils/stable-stringify";
import { computeDerivedStats, countItem } from "./attribute-calculator";
import { formulaEvaluator } from "./formula/formula-evaluator";
import type { GameState } from "./game-state";
import { canTransition } from "./quest-transitions";
import { evaluateCondition, questDefinitionOf } from "./quest-engine";
import { privateSceneBlocksEntry } from "./private-scene";
import { MAX_RELATION_DELTA } from "./favorability";

/** 关系维度白名单（RELATION_CHANGED 的 dimension 只允许四类） */
const RELATION_DIMENSIONS = new Set(["trust", "hostility", "respect", "affection"]);

export type VerifyResult = { ok: true; patchedEvent?: ProposedEvent } | { ok: false; reason: string };

/**
 * AI 单条提议的金币变动上限（|delta| 超出按幻觉/恶意剔除）。
 * 世界规则未提供金币上限字段，此处取保守常量；`balanceAfter` 另做逐条一致性校验。
 */
import { ENGINE_CONSTANTS } from "@/config/engine-constants";
export const MAX_AI_GOLD_DELTA = ENGINE_CONSTANTS.AI_EVENT_LIMITS.MAX_GOLD_DELTA;

/** AI 伤害提议上限：目标 maxHp 的比例上限（与攻击公式上界取大后生效） */
export const MAX_DAMAGE_HP_RATIO = ENGINE_CONSTANTS.AI_EVENT_LIMITS.MAX_DAMAGE_HP_RATIO;

/** AI 单条世界时间推进上限（分钟，30 天）：防一次提议把时间推到极远并触发全部定时事件 */
export const MAX_AI_TIME_ADVANCE_MINUTES = ENGINE_CONSTANTS.AI_EVENT_LIMITS.MAX_TIME_ADVANCE_MINUTES;

/** AI 单条经验授予上限（与 MAX_AI_GOLD_DELTA 同级的保守常量，防一次授予天文数字经验） */
export const MAX_AI_EXP_GAIN = ENGINE_CONSTANTS.AI_EVENT_LIMITS.MAX_EXP_GAIN;

/** AI 单条状态效果持续回合上限（remainingTurns） */
export const MAX_AI_STATUS_EFFECT_TURNS = ENGINE_CONSTANTS.AI_EVENT_LIMITS.MAX_STATUS_EFFECT_TURNS;

/** 计算攻击公式上界时假设的技能倍率上限（含暴击系数） */
const MAX_SKILL_MULTIPLIER = ENGINE_CONSTANTS.AI_EVENT_LIMITS.MAX_SKILL_MULTIPLIER;

/**
 * 系统内部事件：只允许引擎自身产生，AI 提议一律拒绝。
 * （这些事件的载荷含内联定义快照/索引，落地等价于让 AI 直接写权威状态）
 */
const SYSTEM_ONLY_EVENT_TYPES = new Set([
  "PLAYER_INTENT_DECLARED", "PRIVATE_SCENE_ENTERED",
  "WEEKLY_QUESTS_ROLLED",
  "WEEKLY_QUEST_ASSIGNED",
  "WEEKLY_QUEST_EXPIRED",
  "QUEST_UNLOCKED",
  "SKILL_LEARNED", "SKILL_TRAINED", "SKILL_USED", "RESOURCE_CONSUMED", "CHARACTER_ACTION_COMPLETED",
  "LOOT_DROPPED", "LOOT_CLAIMED", "LOOT_DISCARDED",
  "COMBAT_STARTED", "COMBAT_ENDED", "COMBAT_SESSION_UPDATED", "COMBAT_ACTION_TAKEN",
  "CHARACTER_INCAPACITATED", "CHARACTER_RECOVERED",
]);

/**
 * 隐藏类提议：玩家不可见的幕后事实。
 * 本仓库取两类：①NPC 幕后获知事实（NPC_LEARNED_FACT）；②隐藏任务线（type === "hidden"）的 QUEST_* 事件。
 * 世界规则 aiMayProposeHiddenEvents === false 时一律拒绝。
 */
const HIDDEN_EVENT_TYPES = new Set(["NPC_LEARNED_FACT"]);

/** 载荷中的地点引用键（checkReferences 的通用键表不含地点，这里补齐） */
const LOCATION_PAYLOAD_KEYS = ["toLocationId", "fromLocationId", "locationId"];

/**
 * 动态地点守卫常量（LOCATION_ADDED）。
 * 产品要求「随剧情自由生长、不限量」，因此这里**不做数量/频率限制**，
 * 只对结构做硬约束：合法且未占用的 id、有界的名称与描述、类型白名单、危险度与通行时间范围、
 * 以及**必须连接到已有地点**（否则新地点不可达，地图上会成为一个死岛）。
 */
const LOCATION_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const LOCATION_TYPES: ReadonlySet<string> = new Set(["town", "wilderness", "dungeon", "interior", "special"]);
const MAX_LOCATION_NAME_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_LOCATION_NAME;
const MAX_LOCATION_DESCRIPTION_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_LOCATION_DESCRIPTION;
const MAX_TRAVEL_MINUTES = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_TRAVEL_MINUTES;

/** 队伍上限（平衡守卫：队伍过大会让战斗与叙述都失去焦点；离队后可再次招募） */
const MAX_PARTY_SIZE = ENGINE_CONSTANTS.MAX_PARTY_SIZE;

/** AI 即兴新增角色/物品的结构上限（防止把超长文本写进权威状态与提示词） */
const MAX_ADDED_NPC_NAME_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_NPC_NAME;
const MAX_ADDED_NPC_DESCRIPTION_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_NPC_DESCRIPTION;
const MAX_ADDED_NPC_PERSONALITY_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_NPC_PERSONALITY;
const MAX_ADDED_ITEM_NAME_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_ITEM_NAME;
const MAX_ADDED_ITEM_DESCRIPTION_LENGTH = ENGINE_CONSTANTS.STRUCTURAL_LIMITS.MAX_ITEM_DESCRIPTION;
const MAX_ADDED_QUEST_TITLE_LENGTH = 60;
const MAX_ADDED_QUEST_DESCRIPTION_LENGTH = 1000;
const ITEM_RARITIES: ReadonlySet<string> = new Set(["common", "uncommon", "rare", "epic", "legendary", "unique"]);
/** 召唤队友的最长集结时间（分钟） */
const MAX_SUMMON_MINUTES = 240;

const OK: VerifyResult = { ok: true };

function fail(reason: string): VerifyResult {
  return { ok: false, reason };
}

/** 构造钳制后的事件副本（绝不修改入参） */
function patched(event: ProposedEvent, payloadPatch: Record<string, unknown>): VerifyResult {
  return { ok: true, patchedEvent: { ...event, payload: { ...event.payload, ...payloadPatch } } };
}

/**
 * 键排序的稳定 JSON 序列化（提议去重键用）：转发到 `@/utils/stable-stringify`
 * （P3 重复实现合并；数组顺序保留、对象键按字典序递归排序）。
 */
export const canonicalJson = stableStringify;

/** SHA-256（db/checksum，Web Crypto）后截断 8 位 hex */
export async function hash8(text: string): Promise<string> {
  return (await sha256Hex(text)).slice(0, 8);
}

/**
 * 提议去重键：`prop-${turnId}-${index}-${hash8(canonicalJson({ type, actorId, targetIds, payload }))}`。
 * 语义：同一回合、同一 AI 输出下标的同一事件内容 → 同一键（重试叙事后重建的卡片天然幂等）。
 */
export async function buildProposalId(turnId: TurnId, index: number, event: ProposedEvent): Promise<string> {
  const digest = await hash8(
    canonicalJson({
      type: event.type,
      actorId: event.actorId ?? null,
      targetIds: event.targetIds ?? [],
      payload: event.payload,
    }),
  );
  return `prop-${turnId}-${index}-${digest}`;
}

/** 隐藏类判定（world.ts 的 aiMayProposeHiddenEvents 为 false 时拒绝） */
function isHiddenProposal(event: ProposedEvent, state: GameState): boolean {
  if (HIDDEN_EVENT_TYPES.has(event.type)) return true;
  if (event.type.startsWith("QUEST_")) {
    const quest = state.quests.get(String(event.payload.questId ?? ""));
    return quest?.type === "hidden";
  }
  return false;
}

/** 角色可行动：alive 且非 incapacitated/dead（与 action-validator 的行动主体校验同语义） */
function actorActionable(event: ProposedEvent, state: GameState): VerifyResult {
  if (!event.actorId) return OK;
  const actor = state.characters.get(event.actorId);
  if (!actor) return OK; // 引用校验已剔除不存在的引用；地点型 actorId 无行动能力概念
  if (!actor.alive || actor.actionState === "dead") return fail(`角色已死亡，无法执行提议：${actor.name}`);
  if (actor.actionState === "incapacitated") return fail(`角色当前无法行动：${actor.name}`);
  return OK;
}

/** 攻击公式上界：攻击方攻击值 × 技能倍率（含暴击）×（防御按 0 计）；公式不可用时退化为 0 */
function attackUpperBound(state: GameState, attackerId: string | undefined): number {
  const ruleset = state.world.ruleset;
  const attacker = attackerId ? state.characters.get(attackerId) : undefined;
  if (!attacker) return 0;
  try {
    const stats = computeDerivedStats(attacker.finalAttributes, ruleset, { attack: 0, defense: 0 });
    return Math.max(
      0,
      Math.floor(
        formulaEvaluator.evaluate(ruleset.formulas.damage, {
          attack: stats.attack,
          defense: 0,
          skillMultiplier: ruleset.formulas.critMultiplier * MAX_SKILL_MULTIPLIER,
        }),
      ),
    );
  } catch {
    return 0;
  }
}

/** 世界等级上限（规则非法时退化为 1，保证钳制方向始终存在） */
function levelCapOf(state: GameState): number {
  const raw = Number(state.world.ruleset.formulas.levelCap);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

/** 升到 level 所需的累计经验（世界公式不可用时返回 undefined：跳过该检查、保留等级上限约束） */
function expThresholdForLevel(state: GameState, level: number): number | undefined {
  try {
    const value = formulaEvaluator.evaluate(state.world.ruleset.formulas.expRequired, { level });
    return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * CHARACTER_SPAWNED 快照守卫：AI 提议「引入新 NPC」时必须给出结构合法且数值在界内的角色。
 * 载荷里的 character 会被归约器**原样写入**权威状态，等价于直接改状态，故必须逐字段核对。
 */
function verifySpawnSnapshot(event: ProposedEvent, state: GameState): VerifyResult {
  const raw = event.payload.character;
  if (!raw || typeof raw !== "object") return fail("生成角色载荷缺失 character 快照");
  const spawned = raw as Record<string, unknown>;
  const id = String(spawned.id ?? "");
  const kind = String(spawned.kind ?? "");
  const locationId = String(spawned.locationId ?? "");
  if (!id) return fail("生成角色缺少 id");
  if (state.characters.has(id)) return fail(`角色 id 已存在，不能重复生成：${id}`);
  if (kind !== "npc") return fail(`AI 只能提议生成 NPC（kind=${kind || "缺失"}）`);
  if (!state.world.locations.some((l) => l.id === locationId)) {
    return fail(`生成角色的地点不存在：${locationId}`);
  }
  const level = Number(spawned.level ?? 1);
  const cap = levelCapOf(state);
  if (!Number.isInteger(level) || level < 1 || level > cap) {
    return fail(`生成角色等级越界（${String(spawned.level)}，允许 1~${cap}）`);
  }
  for (const key of ["experience", "hp", "mp", "stamina"]) {
    const value = Number(spawned[key] ?? 0);
    if (!Number.isFinite(value) || value < 0) {
      return fail(`生成角色的 ${key} 非法：${String(spawned[key])}`);
    }
  }
  const baseAttrs = spawned.baseAttributes;
  if (baseAttrs && typeof baseAttrs === "object") {
    for (const [attr, val] of Object.entries(baseAttrs as Record<string, unknown>)) {
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0 || num > 500) {
        return fail(`生成角色的基础属性 ${attr} 越界（${String(val)}，允许 0~500）`);
      }
    }
  }
  const currencies = spawned.currencies;
  if (currencies && typeof currencies === "object") {
    for (const [currencyId, value] of Object.entries(currencies as Record<string, unknown>)) {
      const amount = Number(value);
      if (!Number.isFinite(amount) || amount < 0) {
        return fail(`生成角色的货币非法（${currencyId}）：${String(value)}`);
      }
    }
  }
  return OK;
}

/** 类型级守卫（full）：按事件类型核对落地时刻状态的前置条件，逐条剔除 */
function verifyTypeGuard(event: ProposedEvent, state: GameState): VerifyResult {
  const p = event.payload;
  switch (event.type) {
    case "ITEM_ACQUIRED":
    case "ITEM_REMOVED": {
      if (p.transferFrom !== undefined || p.transferTo !== undefined) return fail("物品实例转移只允许由交易引擎生成");
      const itemId = String(p.itemId ?? "");
      const def = state.world.items.find((i) => i.id === itemId);
      if (!def) return fail(`物品不存在：${itemId}`);
      const quantity = Number(p.quantity ?? 1);
      if (!Number.isFinite(quantity) || quantity <= 0) return fail(`物品数量非法：${String(p.quantity)}`);
      const maxStack = def.maxStack ?? 99;
      if (quantity > maxStack) return fail(`物品数量超过堆叠上限（${quantity} > ${maxStack}）：${itemId}`);
      if (event.type === "ITEM_ACQUIRED" && def.unique) {
        for (const char of state.characters.values()) {
          if (char.inventory.some((s) => s.itemId === itemId) || Object.values(char.equipment).includes(itemId)) {
            return fail(`唯一物品已存在，不能重复生成：${def.name}（${itemId}）`);
          }
        }
      }
      return OK;
    }
    case "NPC_LEARNED_FACT": {
      // P2-7 防御纵深：知识必须有来源事件（可达性在落地前由 store 以事件日志逐条校验）
      const holderId = String(p.npcId ?? event.actorId ?? "");
      const holder = state.characters.get(holderId);
      if (!holder) return fail(`知识注入的目标角色不存在：${holderId}`);
      if (!holder.alive) return fail(`已死亡角色不可能获得新知识：${holder.name}`);
      if (!String(p.sourceEventId ?? "")) return fail("知识事实缺少来源事件（sourceEventId），拒绝凭空注入");
      return OK;
    }
    case "NPC_ADDED": {
      // AI 即兴新增角色：结构必须合法（id 唯一、地点存在、长度有界）；不做「是否合理」的判断
      const newId = String(p.newNpcId ?? "");
      if (!LOCATION_ID_RE.test(newId)) return fail(`新角色 id 非法：${newId || "(空)"}`);
      if (state.characters.has(newId)) return fail(`角色已存在：${newId}`);
      const name = String(p.name ?? "").trim();
      if (!name) return fail("新角色缺少名称");
      if (name.length > MAX_ADDED_NPC_NAME_LENGTH) return fail(`新角色名称过长（>${MAX_ADDED_NPC_NAME_LENGTH} 字）`);
      const description = String(p.description ?? "").trim();
      if (!description) return fail(`新角色「${name}」缺少描述`);
      if (description.length > MAX_ADDED_NPC_DESCRIPTION_LENGTH) {
        return fail(`新角色「${name}」描述过长（>${MAX_ADDED_NPC_DESCRIPTION_LENGTH} 字）`);
      }
      const personality = String(p.personality ?? "");
      if (personality.length > MAX_ADDED_NPC_PERSONALITY_LENGTH) {
        return fail(`新角色「${name}」个性提示词过长（>${MAX_ADDED_NPC_PERSONALITY_LENGTH} 字）`);
      }
      const locationId = String(p.locationId ?? "");
      if (!state.world.locations.some((l) => l.id === locationId)) {
        return fail(`新角色「${name}」的地点不存在：${locationId || "(空)"}`);
      }
      if (privateSceneBlocksEntry(state, locationId, newId)) return fail("私人场景暂不允许其他人进入");
      const level = Number(p.level);
      const levelCap = state.world.ruleset.formulas.levelCap;
      if (p.level !== undefined && (!Number.isFinite(level) || level < 1 || level > levelCap)) {
        return fail(`新角色等级必须在 1-${levelCap}：${String(p.level)}`);
      }
      const factionId = String(p.factionId ?? "");
      if (factionId && !state.world.factions.some((f) => f.id === factionId)) {
        return fail(`新角色的阵营不存在：${factionId}`);
      }
      if (p.isCompanion === true && state.party.length >= MAX_PARTY_SIZE) {
        return fail(`队伍已满（上限 ${MAX_PARTY_SIZE} 人），新角色不能直接入队`);
      }
      return OK;
    }
    case "ITEM_ADDED": {
      const itemId = String(p.itemId ?? "");
      if (!LOCATION_ID_RE.test(itemId)) return fail(`新物品 id 非法：${itemId || "(空)"}`);
      if (state.world.items.some((i) => i.id === itemId)) return fail(`物品已存在：${itemId}`);
      const name = String(p.name ?? "").trim();
      if (!name) return fail("新物品缺少名称");
      if (name.length > MAX_ADDED_ITEM_NAME_LENGTH) return fail(`新物品名称过长（>${MAX_ADDED_ITEM_NAME_LENGTH} 字）`);
      const description = String(p.description ?? "").trim();
      if (!description) return fail(`新物品「${name}」缺少描述`);
      if (description.length > MAX_ADDED_ITEM_DESCRIPTION_LENGTH) {
        return fail(`新物品「${name}」描述过长（>${MAX_ADDED_ITEM_DESCRIPTION_LENGTH} 字）`);
      }
      const rarity = String(p.rarity ?? "");
      if (rarity && !ITEM_RARITIES.has(rarity)) return fail(`新物品稀有度非法：${rarity}`);
      return OK;
    }
    case "QUEST_ADDED": {
      const questId = String(p.questId ?? "");
      if (!LOCATION_ID_RE.test(questId)) return fail(`新任务 id 非法：${questId || "(空)"}`);
      if (state.quests.has(questId) || state.world.quests.some((q) => q.id === questId)) {
        return fail(`任务已存在：${questId}`);
      }
      const title = String(p.title ?? "").trim();
      if (!title) return fail("新任务缺少标题");
      if (title.length > MAX_ADDED_QUEST_TITLE_LENGTH) {
        return fail(`新任务标题过长（>${MAX_ADDED_QUEST_TITLE_LENGTH} 字）`);
      }
      const description = String(p.description ?? "").trim();
      if (!description) return fail(`新任务「${title}」缺少描述`);
      if (description.length > MAX_ADDED_QUEST_DESCRIPTION_LENGTH) {
        return fail(`新任务「${title}」描述过长（>${MAX_ADDED_QUEST_DESCRIPTION_LENGTH} 字）`);
      }
      if (p.issuerNpcId && !state.characters.has(String(p.issuerNpcId))) {
        return fail(`发布任务的 NPC 不存在：${String(p.issuerNpcId)}`);
      }
      const rewards = (p.rewards ?? {}) as Record<string, unknown>;
      const exp = Number(rewards.exp ?? 0);
      if (exp > 500) return fail(`新任务经验报酬超出上限（${exp} > 500）`);
      const gold = Number(rewards.gold ?? 0);
      if (gold > 1000) return fail(`新任务金币报酬超出上限（${gold} > 1000）`);
      const items = Array.isArray(rewards.itemTemplateIds) ? rewards.itemTemplateIds : [];
      if (items.length > 3) return fail("新任务奖励物品数量超出上限（>3）");
      for (const itemId of items) {
        if (!state.world.items.some((i) => i.id === itemId)) return fail(`奖励物品不存在：${itemId}`);
      }
      return OK;
    }
    case "COMPANION_RECRUITED": {
      const target = state.characters.get(String(p.characterId ?? ""));
      if (!target) return fail(`招募对象不存在：${String(p.characterId)}`);
      if (target.kind === "player") return fail("不能把玩家自己招募为队友");
      if (!target.alive) return fail(`${target.name} 已死亡，无法加入队伍`);
      if (state.party.includes(target.id)) return fail(`${target.name} 已在队伍中`);
      if (state.party.length >= MAX_PARTY_SIZE) {
        return fail(`队伍已满（上限 ${MAX_PARTY_SIZE} 人），请先让部分队友离队`);
      }
      // 招募必须在场：与行动层同一口径（远程书信式招募不作为一种既有机制偷偷放行）
      const actor = state.characters.get(String(event.actorId ?? ""));
      if (actor && actor.locationId !== target.locationId) {
        return fail(`${target.name} 不在 ${actor.name} 所在的地点`);
      }
      return OK;
    }
    case "COMPANION_DISMISSED": {
      const id = String(p.characterId ?? "");
      if (!state.party.includes(id)) return fail(`该角色不在队伍中：${id}`);
      return OK;
    }
    case "COMPANION_SUMMONED": {
      const target = state.characters.get(String(p.characterId ?? ""));
      if (!target) return fail(`召唤目标不存在：${String(p.characterId)}`);
      if (!target.alive) return fail(`${target.name} 已死亡，无法响应召唤`);
      if (!state.party.includes(target.id)) {
        return fail(`${target.name} 不在队伍中：只有队友才能被召唤到身边`);
      }
      const player = [...state.characters.values()].find((character) => character.kind === "player");
      if (player && privateSceneBlocksEntry(state, player.locationId, target.id)) return fail("私人场景暂不允许其他人进入");
      const minutes = Number(p.minutes);
      if (p.minutes !== undefined && (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_SUMMON_MINUTES)) {
        return fail(`集结时间必须是 1-${MAX_SUMMON_MINUTES} 分钟：${String(p.minutes)}`);
      }
      return OK;
    }
    case "LOCATION_ADDED": {
      const newId = String(p.newLocationId ?? "");
      if (!LOCATION_ID_RE.test(newId)) {
        return fail(`新地点 id 非法（需 3-64 位小写字母/数字/连字符/下划线）：${newId}`);
      }
      if (state.world.locations.some((l) => l.id === newId)) return fail(`地点已存在：${newId}`);
      const name = String(p.name ?? "").trim();
      if (!name) return fail("新地点缺少名称");
      if (name.length > MAX_LOCATION_NAME_LENGTH) {
        return fail(`地点名称过长（上限 ${MAX_LOCATION_NAME_LENGTH} 字）：${name}`);
      }
      const description = String(p.description ?? "").trim();
      if (!description) return fail(`新地点「${name}」缺少描述`);
      if (description.length > MAX_LOCATION_DESCRIPTION_LENGTH) {
        return fail(`地点「${name}」描述过长（上限 ${MAX_LOCATION_DESCRIPTION_LENGTH} 字）`);
      }
      const type = String(p.type ?? "");
      if (!LOCATION_TYPES.has(type)) {
        return fail(`地点类型非法：${type}（可选 town/wilderness/dungeon/interior/special）`);
      }
      const danger = Number(p.dangerLevel);
      if (!Number.isFinite(danger) || danger < 0 || danger > 10) {
        return fail(`危险度必须是 0-10 的有限数：${String(p.dangerLevel)}`);
      }
      const fromId = String(p.fromLocationId ?? "");
      if (!fromId) return fail(`新地点「${name}」必须指明连接起点 fromLocationId（否则不可到达）`);
      if (fromId === newId) return fail("新地点不能连接到自身");
      // 存在性另有通用载荷地点引用检查（LOCATION_PAYLOAD_KEYS）覆盖，这里再兜一次给出更明确的原因
      if (!state.world.locations.some((l) => l.id === fromId)) return fail(`连接起点不存在：${fromId}`);
      const minutes = Number(p.travelMinutes);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > MAX_TRAVEL_MINUTES) {
        return fail(`通行时间必须是 1-${MAX_TRAVEL_MINUTES} 分钟之间：${String(p.travelMinutes)}`);
      }
      return OK;
    }
    case "ITEM_CONSUMED": {
      const c = state.characters.get(String(event.actorId ?? ""));
      if (!c) return fail("消耗提议缺少有效的行动角色");
      const itemId = String(p.itemId ?? "");
      const instance = state.itemInstances.get(String(p.instanceId ?? ""));
      if (instance) {
        if (instance.ownerId !== c.id) return fail(`物品实例不属于该角色：${instance.id}`);
        if (instance.itemId !== itemId) {
          return fail(`物品实例与 itemId 不一致（${instance.itemId} ≠ ${itemId}）`);
        }
      }
      const quantity = Number(p.quantity ?? 1);
      if (!Number.isFinite(quantity) || quantity <= 0) return fail(`消耗数量非法：${String(p.quantity)}`);
      const owned = countItem(c.inventory, itemId);
      if (owned < quantity) return fail(`背包中 ${itemId} 数量不足（${owned} < ${quantity}）`);
      return OK;
    }
    case "ITEM_EQUIPPED": {
      const c = state.characters.get(String(event.actorId ?? ""));
      if (!c) return fail("装备提议缺少有效的行动角色");
      const itemId = String(p.itemId ?? "");
      const instanceId = String(p.instanceId ?? "");
      const slot = String(p.slot ?? "");
      const def = state.world.items.find((i) => i.id === itemId);
      if (!def) return fail(`物品不存在：${itemId}`);
      if (!def.equipSlot) return fail(`${def.name} 不是装备，不能装备`);
      if (slot !== def.equipSlot) {
        return fail(`装备槽位与物品定义不符（${slot} ≠ ${def.equipSlot}）：${def.name}`);
      }
      // 实例必须存在且属于行动角色：防 AI 凭空造物（P1-1）
      const instance = state.itemInstances.get(instanceId);
      if (!instance) return fail(`物品实例不存在：${instanceId}`);
      if (instance.ownerId !== c.id) return fail(`物品实例不属于该角色：${instanceId}`);
      if (instance.itemId !== itemId) {
        return fail(`物品实例与 itemId 不一致（${instance.itemId} ≠ ${itemId}）`);
      }
      const inInventory = c.inventory.some(
        (s) => s.itemId === itemId && (s.instanceId === instanceId || !s.instanceId),
      );
      if (!inInventory) return fail(`物品不在背包中，无法装备：${def.name}`);
      if (Object.entries(c.equipment).some(([otherSlot, id]) => id === instanceId && otherSlot !== slot)) {
        return fail(`物品实例已装备在其他槽位：${instanceId}`);
      }
      return OK;
    }
    case "ITEM_UNEQUIPPED": {
      const c = state.characters.get(String(event.actorId ?? ""));
      if (!c) return fail("卸装提议缺少有效的行动角色");
      const instanceId = String(p.instanceId ?? "");
      const slot = String(p.slot ?? "");
      if (!slot) return fail("卸装提议缺少槽位");
      // 只有「该槽位当前确实装备着这个实例」才允许卸下：防 AI 凭空把任意物品塞进背包（P1-1）
      if (c.equipment[slot] !== instanceId) {
        return fail(`该槽位未装备此物品（${slot}）：${instanceId}`);
      }
      const instance = state.itemInstances.get(instanceId);
      if (instance) {
        if (instance.ownerId !== c.id) return fail(`物品实例不属于该角色：${instanceId}`);
        if (instance.itemId !== String(p.itemId ?? "")) {
          return fail(`物品实例与 itemId 不一致（${instance.itemId} ≠ ${String(p.itemId)}）`);
        }
      }
      return OK;
    }
    case "GOLD_CHANGED": {
      const delta = Number(p.delta);
      if (!Number.isFinite(delta) || delta === 0) return fail(`金币变动非法：${String(p.delta)}`);
      if (Math.abs(delta) > MAX_AI_GOLD_DELTA) {
        return fail(`金币变动超出单条上限（|${delta}| > ${MAX_AI_GOLD_DELTA}）`);
      }
      // balanceAfter 与当前余额不符则剔除（AI 常见幻觉：凭空声明余额）
      if (p.balanceAfter !== undefined) {
        const actor = event.actorId ? state.characters.get(event.actorId) : undefined;
        const currencyId = String(p.currencyId ?? "");
        const current = actor?.currencies[currencyId] ?? 0;
        const expected = current + delta;
        if (Number(p.balanceAfter) !== expected) {
          return fail(`balanceAfter（${String(p.balanceAfter)}）与当前余额 + delta（${expected}）不符`);
        }
      }
      return OK;
    }
    case "DAMAGE_APPLIED": {
      // P0-3 一击必杀封堵：DAMAGE_APPLIED 必须携带有效角色 actorId
      if (!event.actorId) return fail("伤害提议缺少 actorId（攻击者），无法校验伤害上界");
      const attacker = state.characters.get(event.actorId);
      if (!attacker) return fail(`伤害提议的攻击者不存在：${event.actorId}`);
      const target = state.characters.get(String(p.targetId ?? ""));
      if (!target) return OK; // 引用校验已剔除
      if (!target.alive) return fail(`目标已死亡，无法受伤：${target.name}`);
      const amount = Number(p.amount);
      if (!Number.isFinite(amount) || amount < 0) return fail(`伤害数值非法：${String(p.amount)}`);
      // 上界 = 攻击公式上界 与 目标 maxHp 比例上限 取大（前者覆盖高攻角色，后者覆盖公式不可用场景）
      const cap = Math.max(attackUpperBound(state, event.actorId), Math.floor(target.maxHp * MAX_DAMAGE_HP_RATIO));
      // 宽进严出：超上限时钳制到上界（返回副本，不修改入参）
      if (amount > cap) return patched(event, { amount: cap });
      return OK;
    }
    case "QUEST_ACCEPTED":
    case "QUEST_STAGE_CHANGED":
    case "QUEST_OBJECTIVE_PROGRESS":
    case "QUEST_COMPLETED":
    case "QUEST_FAILED":
    case "QUEST_ABANDONED": {
      const quest = state.quests.get(String(p.questId ?? ""));
      if (!quest) return OK; // 引用校验已剔除
      if (event.type === "QUEST_ACCEPTED") {
        if (quest.status === "completed" && !questDefinitionOf(state, quest)?.repeatable) return fail(`任务不可重复接受：${quest.title}`);
        return canTransition(quest.status, "active")
          ? OK
          : fail(`任务状态不允许接受（${quest.status}）：${quest.title}`);
      }
      if (event.type === "QUEST_COMPLETED") {
        return canTransition(quest.status, "completed")
          ? OK
          : fail(`任务状态不允许完成（${quest.status}）：${quest.title}`);
      }
      if (event.type === "QUEST_FAILED") {
        return canTransition(quest.status, "failed")
          ? OK
          : fail(`任务状态不允许失败（${quest.status}）：${quest.title}`);
      }
      if (event.type === "QUEST_ABANDONED") {
        return canTransition(quest.status, "abandoned")
          ? OK
          : fail(`任务状态不允许放弃（${quest.status}）：${quest.title}`);
      }
      // 阶段 / 目标进度：仅限进行中的任务（阶段只允许向前推进一格）
      if (quest.status !== "active") return fail(`任务未处于进行中（${quest.status}）：${quest.title}`);
      if (event.type === "QUEST_STAGE_CHANGED") {
        const toStage = Number(p.toStage);
        if (!Number.isFinite(toStage) || toStage !== quest.stage + 1) {
          return fail(`任务阶段只能逐格推进（${quest.stage} → ${String(p.toStage)}）：${quest.title}`);
        }
        return OK;
      }
      const objective = quest.objectives.find((o) => o.objectiveId === String(p.objectiveId ?? ""));
      if (!objective) return fail(`任务目标不存在：${String(p.objectiveId)}`);
      // 进度必须单调向前且不超过所需（防 AI 一次把目标推到完成）
      const current = Number(p.current);
      if (!Number.isInteger(current) || current < 0) {
        return fail(`任务目标进度非法：${String(p.current)}`);
      }
      if (current < objective.current) {
        return fail(`任务目标进度不能回退（${objective.current} → ${current}）：${quest.title}`);
      }
      if (current > objective.required) {
        return fail(`任务目标进度超过所需（${current} > ${objective.required}）：${quest.title}`);
      }
      return OK;
    }
    case "PLAYER_MOVED": {
      const actor = event.actorId ? state.characters.get(event.actorId) : undefined;
      if (!actor) return fail("移动提议缺少有效的行动角色");
      const privateScene = state.world.locations.find((location) => location.id === actor.locationId)?.privateScene;
      if (privateScene && !Array.isArray(p.followPartyIds)) return fail("离开私人场景须明确同行队友，不能自动带走远处队友");
      if (Array.isArray(p.followPartyIds) && p.followPartyIds.some((id) => {
        const member = state.characters.get(String(id));
        return !member || !member.alive || !state.party.includes(member.id) || member.locationId !== actor.locationId;
      })) return fail("同行队友必须存活且在同一地点");
      const to = String(p.toLocationId ?? "");
      const target = state.world.locations.find((l) => l.id === to);
      if (!target) return fail(`地点不存在：${to}`);
      if (privateSceneBlocksEntry(state, to, actor.id)) return fail("私人场景暂不允许进入");
      // 连通性 + 进入条件（与 action-validator 的 move 校验同语义）
      const links = state.world.connections.filter(
        (c) =>
          (c.fromId === actor.locationId && c.toId === to) ||
          (c.bidirectional && c.fromId === to && c.toId === actor.locationId),
      );
      if (links.length === 0) return fail(`没有通往 ${target.name} 的路线`);
      for (const cond of target.enterConditions ?? []) {
        if (!evaluateCondition(cond, state, actor.id)) {
          return fail(`进入条件未满足，无法前往：${target.name}`);
        }
      }
      const passable = links.some((link) =>
        (link.conditions ?? []).every((cond) => evaluateCondition(cond, state, actor.id)),
      );
      if (!passable) return fail(`通行条件未满足，无法前往：${target.name}`);
      return OK;
    }
    case "NPC_MOVED": {
      const npc = state.characters.get(String(p.characterId ?? ""));
      if (!npc || npc.kind !== "npc") return fail("离场角色必须是现存 NPC");
      if (!npc.alive) return fail(`${npc.name} 已死亡，不能移动`);
      const from = String(p.fromLocationId ?? "");
      const to = String(p.toLocationId ?? "");
      if (from !== npc.locationId) return fail(`${npc.name} 已不在提议中的出发地点`);
      if (from === to) return fail("NPC 目的地与当前位置相同");
      const destination = state.world.locations.find((location) => location.id === to);
      if (!destination) return fail(`NPC 目的地不存在：${to}`);
      if (privateSceneBlocksEntry(state, to, npc.id)) return fail("私人场景暂不允许其他人进入");
      const links = state.world.connections.filter(
        (connection) => (connection.fromId === from && connection.toId === to) ||
          (connection.bidirectional && connection.fromId === to && connection.toId === from),
      );
      if (!links.length) return fail(`${npc.name} 无法沿已知路线前往 ${destination.name}`);
      const passable = links.some((link) =>
        (link.conditions ?? []).every((condition) => evaluateCondition(condition, state, npc.id)),
      );
      if (!passable) return fail(`${npc.name} 不满足前往 ${destination.name} 的路线条件`);
      if ((destination.enterConditions ?? []).some((condition) => !evaluateCondition(condition, state, npc.id))) {
        return fail(`${npc.name} 不满足进入 ${destination.name} 的条件`);
      }
      return OK;
    }
    case "RELATION_CHANGED": {
      // 维度白名单：只允许四类关系维度（防 AI 编造 dimension 污染关系状态）
      const dimension = String(p.dimension ?? "");
      if (!RELATION_DIMENSIONS.has(dimension)) {
        return fail(`关系维度非法：${String(p.dimension)}（仅允许 trust/hostility/respect/affection）`);
      }
      // 幅度上限：与好感度共用 MAX_RELATION_DELTA（防 AI 一步刷满或打崩关系）
      const delta = Number(p.delta);
      if (!Number.isFinite(delta)) return fail(`关系变动数值非法：${String(p.delta)}`);
      // 禁自关系：关系必须指向另一个角色
      if (String(p.subjectId) === String(p.targetId)) {
        return fail("关系变动不允许指向自己（subjectId 与 targetId 相同）");
      }
      const targetChar = state.characters.get(String(p.targetId));
      if (targetChar && !targetChar.alive) {
        return fail(`不能对已死亡角色调整关系：${targetChar.name}`);
      }
      // 宽进严出：超限钳制到单条上限（返回副本，不修改入参）
      if (Math.abs(delta) > MAX_RELATION_DELTA) {
        return patched(event, { delta: Math.max(-MAX_RELATION_DELTA, Math.min(MAX_RELATION_DELTA, delta)) });
      }
      return OK;
    }
    case "NPC_OPINION_SHIFTED": {
      const delta = Number(p.delta);
      if (!Number.isFinite(delta)) return fail(`评价变动数值非法：${String(p.delta)}`);
      if (String(p.fromNpcId) === String(p.toTargetId)) {
        return fail("评价变动不允许指向自己（fromNpcId 与 toTargetId 相同）");
      }
      if (Math.abs(delta) > MAX_RELATION_DELTA) {
        return patched(event, { delta: Math.max(-MAX_RELATION_DELTA, Math.min(MAX_RELATION_DELTA, delta)) });
      }
      return OK;
    }
    case "FAVORABILITY_CHANGED": {
      // 幅度上限：同 RELATION_CHANGED，复用 MAX_RELATION_DELTA
      const delta = Number(p.delta);
      if (!Number.isFinite(delta)) return fail(`好感度变动数值非法：${String(p.delta)}`);
      // 禁自关系：好感度必须指向另一个角色
      if (String(p.subjectId) === String(p.targetId)) {
        return fail("好感度变动不允许指向自己（subjectId 与 targetId 相同）");
      }
      const targetChar = state.characters.get(String(p.targetId));
      if (targetChar && !targetChar.alive) {
        return fail(`不能对已死亡角色调整好感度：${targetChar.name}`);
      }
      // 宽进严出：超限钳制到单条上限（返回副本，不修改入参）
      if (Math.abs(delta) > MAX_RELATION_DELTA) {
        return patched(event, { delta: Math.max(-MAX_RELATION_DELTA, Math.min(MAX_RELATION_DELTA, delta)) });
      }
      return OK;
    }
    case "CHARACTER_SPAWNED":
      return verifySpawnSnapshot(event, state);
    case "WORLD_TIME_ADVANCED": {
      const to = Number(p.to);
      if (!Number.isFinite(to) || !Number.isInteger(to)) return fail(`世界时间非法：${String(p.to)}`);
      if (to < state.worldTime) {
        return fail(`世界时间不能回退（${state.worldTime} → ${to}）`);
      }
      const advance = to - state.worldTime;
      if (advance > MAX_AI_TIME_ADVANCE_MINUTES) {
        return fail(`单条提议的时间推进超限（${advance} > ${MAX_AI_TIME_ADVANCE_MINUTES} 分钟）`);
      }
      return OK;
    }
    case "EXPERIENCE_GAINED": {
      const c = state.characters.get(String(p.characterId ?? ""));
      if (!c) return OK; // 引用校验已剔除
      const amount = Number(p.amount);
      if (!Number.isFinite(amount) || amount <= 0) return fail(`经验数值非法：${String(p.amount)}`);
      // 宽进严出：超限钳制到上限；totalAfter 一律按实际授予重算（返回副本，不修改入参）
      const granted = Math.min(amount, MAX_AI_EXP_GAIN);
      const newTotalAfter = c.experience + Math.floor(granted);
      if (granted !== amount || p.totalAfter !== newTotalAfter) {
        return patched(event, { amount: granted, totalAfter: newTotalAfter });
      }
      return OK;
    }
    case "LEVEL_UP": {
      const c = state.characters.get(String(p.characterId ?? ""));
      if (!c) return OK; // 引用校验已剔除
      const toLevel = Number(p.toLevel);
      const cap = levelCapOf(state);
      if (!Number.isInteger(toLevel) || toLevel < 1) return fail(`升级目标等级非法：${String(p.toLevel)}`);
      if (toLevel <= c.level) return fail(`等级只能提升（${c.level} → ${toLevel}）`);
      // 宽进严出：超出上限时钳制到上限（已达上限才拒绝；返回副本，不修改入参）
      let effectiveLevel = toLevel;
      if (toLevel > cap) {
        if (cap <= c.level) return fail(`已达等级上限（${cap}）`);
        effectiveLevel = cap;
      }
      const required = expThresholdForLevel(state, effectiveLevel);
      if (required !== undefined && c.experience < required) {
        return fail(`经验不足，无法升到 ${effectiveLevel} 级（需要 ${required}，当前 ${c.experience}）`);
      }
      if (effectiveLevel !== toLevel) return patched(event, { toLevel: effectiveLevel });
      return OK;
    }
    case "CHARACTER_HEALED": {
      const target = state.characters.get(String(p.targetId ?? ""));
      if (!target) return OK; // 引用校验已剔除
      if (!target.alive) return fail(`目标已死亡，无法治疗：${target.name}`);
      const amount = Number(p.amount);
      if (!Number.isFinite(amount) || amount <= 0) return fail(`治疗数值非法：${String(p.amount)}`);
      if (amount > target.maxHp) return fail(`治疗量超过目标生命上限（${amount} > ${target.maxHp}）：${target.name}`);
      if (p.hpAfter !== undefined && Number(p.hpAfter) !== Math.min(target.maxHp, target.hp + Math.floor(amount))) {
        return fail(`hpAfter（${String(p.hpAfter)}）与当前生命 + amount 不符`);
      }
      return OK;
    }
    case "RESOURCE_RESTORED": {
      const target = state.characters.get(String(p.targetId ?? ""));
      if (!target) return OK; // 引用校验已剔除
      const resource = String(p.resource ?? "");
      const upper = resource === "mp" ? target.maxMp : resource === "stamina" ? target.maxStamina : undefined;
      if (upper === undefined) return fail(`资源类型非法：${resource}（仅允许 mp/stamina）`);
      const amount = Number(p.amount);
      if (!Number.isFinite(amount) || amount <= 0) return fail(`恢复数值非法：${String(p.amount)}`);
      if (amount > upper) return fail(`恢复量超过上限（${amount} > ${upper}）：${target.name}`);
      return OK;
    }
    case "STATUS_EFFECT_ADDED": {
      if (p.attributeBonuses !== undefined || p.skipNextActionTick !== undefined) {
        return fail("状态属性加成与行动时钟只能由规则技能结算产生");
      }
      const effectId = String(p.effectId ?? "");
      if (!effectId) return fail("状态效果缺少 effectId");
      if (p.remainingTurns === undefined) return OK;
      const turns = Number(p.remainingTurns);
      if (!Number.isInteger(turns) || turns < 1 || turns > MAX_AI_STATUS_EFFECT_TURNS) {
        return fail(`状态效果持续回合非法（${String(p.remainingTurns)}，允许 1~${MAX_AI_STATUS_EFFECT_TURNS}）`);
      }
      return OK;
    }
    case "STATUS_EFFECT_REMOVED": {
      if (!String(p.effectId ?? "")) return fail("状态效果缺少 effectId");
      return OK;
    }
    default:
      // 系统内部事件：AI 提议一律拒绝（这些事件只能由引擎自身产生）
      if (SYSTEM_ONLY_EVENT_TYPES.has(event.type)) {
        return fail(`系统事件不可由 AI 提议：${event.type}`);
      }
      return OK;
  }
}

/**
 * 单条复核（唯一强度）：引用存在性 → 载荷地点引用 → 角色可行动 → 类型级守卫 → 隐藏类禁令。
 * 任何失败只拒绝该条，不触碰权威状态。
 * 钳制发生时返回 patchedEvent（入参绝不被修改）。
 */
export function verifyProposalEvent(event: ProposedEvent, state: GameState): VerifyResult {
  // 0. 阶段六：系统专属内部事件禁令（AI 绝不得直接提议规则变更、系统结算等）
  if (isSystemOnlyEvent(event.type)) {
    return fail(`事件类型 ${event.type} 为系统专属内部事件，系统事件不可由 AI 提议`);
  }
  // 0.1 权限层级判定：restricted 级别事件一律拦截
  const tier = eventTierOf(event);
  if (tier === "restricted") {
    return fail(`事件类型 ${event.type} 属于受限级别（restricted），禁止 AI 提议`);
  }
  // 1. 引用再校验：以落地时刻状态为准，AI 响应时的引用可能已失效
  const refError = checkReferences(event, state);
  if (refError) return fail(refError);
  for (const key of LOCATION_PAYLOAD_KEYS) {
    const value = event.payload[key];
    if (typeof value !== "string" || !value) continue;
    if (!state.world.locations.some((l) => l.id === value)) {
      return fail(`载荷引用了不存在的地点（${key}）：${value}`);
    }
  }
  // 2. 角色 alive / actionState 可行动
  const actorCheck = actorActionable(event, state);
  if (!actorCheck.ok) return actorCheck;
  // 3. 类型级守卫（switch）——可能返回 patchedEvent
  const guardCheck = verifyTypeGuard(event, state);
  if (!guardCheck.ok) return guardCheck;
  // 4. 隐藏类提议禁令
  if (isHiddenProposal(event, state) && !state.world.ruleset.eventLegality.aiMayProposeHiddenEvents) {
    return fail("世界规则禁止 AI 提议隐藏类事件");
  }
  // 传播类型守卫产生的钳制副本
  if (guardCheck.ok && guardCheck.patchedEvent) return guardCheck;
  return OK;
}

/**
 * 批量复核（落地前统一跑单条全量复核，不再按权限层级降级）：
 * - 批量上限截断在类型守卫之前执行（被丢弃事件不会留下钳制副作用）；
 * - 逐条剔除、不阻断批：失败的进 rejected，其余照常 accepted；
 * - accepted 中使用钳制后的副本（入参绝不被修改）。
 */
export function verifyProposalEvents(
  events: ProposedEvent[],
  state: GameState,
): { accepted: ProposedEvent[]; rejected: Array<{ event: ProposedEvent; reason: string }> } {
  const max = state.world.ruleset.eventLegality.maxAiProposedEventsPerTurn;
  const accepted: ProposedEvent[] = [];
  const rejected: Array<{ event: ProposedEvent; reason: string }> = [];
  for (const event of events) {
    // P0-2 批量超限截断前置：先检查配额，再跑类型守卫（被截断事件不经过守卫，不产生钳制副作用）
    if (accepted.length >= max) {
      rejected.push({ event, reason: `超出单回合 AI 提议上限（${max}），已忽略` });
      continue;
    }
    const result = verifyProposalEvent(event, state);
    if (!result.ok) {
      rejected.push({ event, reason: result.reason });
      continue;
    }
    // 使用钳制后的副本（若有），否则使用原事件
    accepted.push(result.patchedEvent ?? event);
  }
  return { accepted, rejected };
}
