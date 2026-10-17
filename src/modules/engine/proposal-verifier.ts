/**
 * AI 提议事件复核器（proposal-verifier）。
 *
 * 以**落地时刻的权威状态**为校验基准——AI 响应时的状态可能已经过期（玩家又走了几步、
 * 角色已死亡、物品已消耗），所以复核必须在落地前一刻重跑，不能拿 AI 响应时的快照作数。
 *
 * 分级执行（见 verifyProposalEvents）：
 * - `auto` 跑 light：只做引用存在性校验（复用 output-validator 导出的 checkReferences）；
 * - `conditional` 跑 full：引用再校验 + 角色可行动 + 类型级守卫 + 隐藏类禁令，逐条剔除、不阻断批；
 * - `confirm` 在玩家点确认时跑 full（见 stores/game.confirmProposal）。
 *
 * 失败隔离：复核失败只剔除单条（或超出上限的尾部）提议，绝不回滚玩家回合与叙事。
 */

import type { ProposedEvent, TurnId } from "@/types";
import { sha256Hex } from "@/db/checksum";
import { checkReferences } from "@/modules/ai/output-validator";
import { computeDerivedStats } from "./attribute-calculator";
import { formulaEvaluator } from "./formula/formula-evaluator";
import type { GameState } from "./game-state";
import { eventTypeRegistry } from "./event-type-registry";
import { canTransition } from "./quest-transitions";
import { evaluateCondition } from "./quest-engine";
import { MAX_RELATION_DELTA } from "@/modules/relations/favorability";

/** 关系维度白名单（RELATION_CHANGED 的 dimension 只允许四类） */
const RELATION_DIMENSIONS = new Set(["trust", "hostility", "respect", "affection"]);

/** 复核强度：light 只查引用；full 追加角色可行动 / 类型级守卫 / 隐藏类禁令 */
export type VerifyLevel = "light" | "full";

export type VerifyResult = { ok: true } | { ok: false; reason: string };

/**
 * AI 单条提议的金币变动上限（|delta| 超出按幻觉/恶意剔除）。
 * 世界规则未提供金币上限字段，此处取保守常量；`balanceAfter` 另做逐条一致性校验。
 */
export const MAX_AI_GOLD_DELTA = 1000;

/** AI 伤害提议上限：目标 maxHp 的比例上限（与攻击公式上界取大后生效） */
export const MAX_DAMAGE_HP_RATIO = 1;

/** 计算攻击公式上界时假设的技能倍率上限（含暴击系数） */
const MAX_SKILL_MULTIPLIER = 2;

/**
 * 隐藏类提议：玩家不可见的幕后事实。
 * 本仓库取两类：①NPC 幕后获知事实（NPC_LEARNED_FACT）；②隐藏任务线（type === "hidden"）的 QUEST_* 事件。
 * 世界规则 aiMayProposeHiddenEvents === false 时一律拒绝。
 */
const HIDDEN_EVENT_TYPES = new Set(["NPC_LEARNED_FACT"]);

/** 载荷中的地点引用键（checkReferences 的通用键表不含地点，这里补齐） */
const LOCATION_PAYLOAD_KEYS = ["toLocationId", "fromLocationId", "locationId"];

const OK: VerifyResult = { ok: true };

function fail(reason: string): VerifyResult {
  return { ok: false, reason };
}

/**
 * 键排序的稳定 JSON 序列化（提议去重键用；与 db/checksum 的 stableStringify 同语义，
 * 数组顺序保留、对象键按字典序递归排序，保证同一提议在任何机器上得到同一字符串）。
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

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

/** 类型级守卫（full）：按事件类型核对落地时刻状态的前置条件，逐条剔除 */
function verifyTypeGuard(event: ProposedEvent, state: GameState): VerifyResult {
  const p = event.payload;
  switch (event.type) {
    case "ITEM_ACQUIRED":
    case "ITEM_REMOVED": {
      const itemId = String(p.itemId ?? "");
      const def = state.world.items.find((i) => i.id === itemId);
      if (!def) return fail(`物品不存在：${itemId}`);
      const quantity = Number(p.quantity ?? 1);
      if (!Number.isFinite(quantity) || quantity <= 0) return fail(`物品数量非法：${String(p.quantity)}`);
      const maxStack = def.maxStack ?? 99;
      if (quantity > maxStack) return fail(`物品数量超过堆叠上限（${quantity} > ${maxStack}）：${itemId}`);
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
      const target = state.characters.get(String(p.targetId ?? ""));
      if (!target) return OK; // 引用校验已剔除
      if (!target.alive) return fail(`目标已死亡，无法受伤：${target.name}`);
      const amount = Number(p.amount);
      if (!Number.isFinite(amount) || amount < 0) return fail(`伤害数值非法：${String(p.amount)}`);
      // 上界 = 攻击公式上界 与 目标 maxHp 比例上限 取大（前者覆盖高攻角色，后者覆盖公式不可用场景）
      const cap = Math.max(attackUpperBound(state, event.actorId), Math.floor(target.maxHp * MAX_DAMAGE_HP_RATIO));
      if (amount > cap) return fail(`伤害超过上限（${amount} > ${cap}）：${target.name}`);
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
      return OK;
    }
    case "PLAYER_MOVED": {
      const actor = event.actorId ? state.characters.get(event.actorId) : undefined;
      if (!actor) return fail("移动提议缺少有效的行动角色");
      const to = String(p.toLocationId ?? "");
      const target = state.world.locations.find((l) => l.id === to);
      if (!target) return fail(`地点不存在：${to}`);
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
    case "RELATION_CHANGED": {
      // 维度白名单：只允许四类关系维度（防 AI 编造 dimension 污染关系状态）
      const dimension = String(p.dimension ?? "");
      if (!RELATION_DIMENSIONS.has(dimension)) {
        return fail(`关系维度非法：${String(p.dimension)}（仅允许 trust/hostility/respect/affection）`);
      }
      // 幅度上限：与好感度共用 MAX_RELATION_DELTA（防 AI 一步刷满或打崩关系）
      const delta = Number(p.delta);
      if (!Number.isFinite(delta) || Math.abs(delta) > MAX_RELATION_DELTA) {
        return fail(`关系变动超出单条上限（|${String(p.delta)}| > ${MAX_RELATION_DELTA}）`);
      }
      // 禁自关系：关系必须指向另一个角色
      if (String(p.subjectId) === String(p.targetId)) {
        return fail("关系变动不允许指向自己（subjectId 与 targetId 相同）");
      }
      return OK;
    }
    case "FAVORABILITY_CHANGED": {
      // 幅度上限：同 RELATION_CHANGED，复用 MAX_RELATION_DELTA
      const delta = Number(p.delta);
      if (!Number.isFinite(delta) || Math.abs(delta) > MAX_RELATION_DELTA) {
        return fail(`好感度变动超出单条上限（|${String(p.delta)}| > ${MAX_RELATION_DELTA}）`);
      }
      // 禁自关系：好感度必须指向另一个角色
      if (String(p.subjectId) === String(p.targetId)) {
        return fail("好感度变动不允许指向自己（subjectId 与 targetId 相同）");
      }
      return OK;
    }
    default:
      return OK;
  }
}

/**
 * 单条复核。level = "light" 只查引用；level = "full" 追加角色可行动 / 类型级守卫 / 隐藏类禁令。
 * 任何失败只拒绝该条，不触碰权威状态。
 */
export function verifyProposalEvent(event: ProposedEvent, state: GameState, level: VerifyLevel): VerifyResult {
  // 1. 引用再校验（light / full 都跑）：以落地时刻状态为准，AI 响应时的引用可能已失效
  const refError = checkReferences(event, state);
  if (refError) return fail(refError);
  for (const key of LOCATION_PAYLOAD_KEYS) {
    const value = event.payload[key];
    if (typeof value !== "string" || !value) continue;
    if (!state.world.locations.some((l) => l.id === value)) {
      return fail(`载荷引用了不存在的地点（${key}）：${value}`);
    }
  }
  if (level === "light") return OK;

  // ---- full 复核 ----
  // 2. 角色 alive / actionState 可行动
  const actorCheck = actorActionable(event, state);
  if (!actorCheck.ok) return actorCheck;
  // 3. 类型级守卫（switch）
  const guardCheck = verifyTypeGuard(event, state);
  if (!guardCheck.ok) return guardCheck;
  // 4. 隐藏类提议禁令
  if (isHiddenProposal(event, state) && !state.world.ruleset.eventLegality.aiMayProposeHiddenEvents) {
    return fail("世界规则禁止 AI 提议隐藏类事件");
  }
  return OK;
}

/**
 * 批量复核（落地前的分级分流）：
 * - `auto` 跑 light（仅引用），其余层级（conditional / confirm / restricted）跑 full；
 * - 逐条剔除、不阻断批：失败的进 rejected，其余照常 accepted；
 * - 批量上限 `ruleset.eventLegality.maxAiProposedEventsPerTurn`：超出部分进 rejected（不消耗配额的是被剔除项）。
 */
export function verifyProposalEvents(
  events: ProposedEvent[],
  state: GameState,
): { accepted: ProposedEvent[]; rejected: Array<{ event: ProposedEvent; reason: string }> } {
  const max = state.world.ruleset.eventLegality.maxAiProposedEventsPerTurn;
  const accepted: ProposedEvent[] = [];
  const rejected: Array<{ event: ProposedEvent; reason: string }> = [];
  for (const event of events) {
    const level: VerifyLevel = eventTypeRegistry.tierOf(event.type) === "auto" ? "light" : "full";
    const result = verifyProposalEvent(event, state, level);
    if (!result.ok) {
      rejected.push({ event, reason: result.reason });
      continue;
    }
    if (accepted.length >= max) {
      rejected.push({ event, reason: `超出单回合 AI 提议上限（${max}），已忽略` });
      continue;
    }
    accepted.push(event);
  }
  return { accepted, rejected };
}
