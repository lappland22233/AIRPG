/**
 * 输出校验器：AIStoryResponse → Schema 校验 → 引用存在性 → NPC 知识可达性 →
 * 事件载荷 Schema → 四级权限分级。
 * AI 提出的事件不等于事件已经发生：全部通过后才成为"待结算提议"。
 */

import type {
  AIStoryResponse,
  AIInteractionResponse,
  AiActionChoice,
  DialogueResponse,
  EventPermissionDecision,
  GameAction,
  ProposedEvent,
} from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { validateAgainstSchema } from "@/modules/engine/schema-validator";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import {
  AI_DIALOGUE_SCHEMA,
  AI_INTERACTION_SCHEMA,
  AI_NPC_AGENCY_SCHEMA,
  AI_NARRATION_SCHEMA,
  AI_STORY_RESPONSE_SCHEMA,
  extractJsonPayload,
} from "./output-schema";
import { MAX_RELATION_DELTA } from "@/modules/relations/favorability";
import { AiServiceError } from "@/types/ai";
import { findPlayer } from "@/modules/engine/state-utils";

export interface ValidatedProposal {
  response: AIStoryResponse;
  /** 通过校验的事件提议（仍须经回合管道结算） */
  proposedEvents: ProposedEvent[];
  /** 每个事件的权限决策（index = 在 AI 返回 proposedEvents 中的下标，供提议去重键使用） */
  decisions: Array<{ event: ProposedEvent; decision: EventPermissionDecision; index?: number }>;
  /** 被拒绝的提议及原因（对话引用类拒绝无下标） */
  rejected: Array<{ event: ProposedEvent; reason: string; index?: number }>;
}

export class OutputValidationError extends AiServiceError {
  constructor(type: "invalid_json" | "schema_violation" | "truncated_output", message: string) {
    super(type, message, undefined, type !== "schema_violation");
    this.name = "OutputValidationError";
  }
}

function parseNarrationWithSchema(raw: string, schema: typeof AI_NARRATION_SCHEMA, label: string): AIStoryResponse {
  const payload = extractJsonPayload(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new OutputValidationError("invalid_json", "AI 输出不是有效 JSON");
  }
  const result = validateAgainstSchema(parsed, schema);
  if (!result.ok) {
    throw new OutputValidationError("schema_violation", `${label}输出不符合 Schema：${result.errors.join("；")}`);
  }
  const response = parsed as AIStoryResponse;
  if (response.narration.length >= 7900) {
    throw new OutputValidationError("truncated_output", "AI 输出可能被 Token 上限截断");
  }
  return response;
}

/** 旁白通道：解析 + Schema 校验（不含 dialogue 字段） */
export function parseNarrationResponse(raw: string): AIStoryResponse {
  return parseNarrationWithSchema(raw, AI_NARRATION_SCHEMA, "旁白");
}

/** NPC 自主决策不负责写旁白，但仍校验同一组提议字段。 */
export function parseNpcAgencyResponse(raw: string): AIStoryResponse {
  return parseNarrationWithSchema(raw, AI_NPC_AGENCY_SCHEMA, "NPC 自主决策");
}

/** 对白通道：解析 + Schema 校验 */
export function parseDialogueResponse(raw: string): DialogueResponse {
  const payload = extractJsonPayload(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new OutputValidationError("invalid_json", "对白输出不是有效 JSON");
  }
  const result = validateAgainstSchema(parsed, AI_DIALOGUE_SCHEMA);
  if (!result.ok) {
    throw new OutputValidationError("schema_violation", `对白输出不符合 Schema：${result.errors.join("；")}`);
  }
  const response = parsed as DialogueResponse;
  return {
    lines: Array.isArray(response.lines) ? response.lines : [],
    favorDelta: response.favorDelta,
    suggestedChoices: Array.isArray(response.suggestedChoices) ? response.suggestedChoices : undefined,
  };
}

/** Dialog interaction agent: reject free text so world changes can only enter as typed proposals. */
export function parseInteractionResponse(raw: string): AIInteractionResponse {
  const payload = extractJsonPayload(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new OutputValidationError("invalid_json", "交互行动输出不是有效 JSON");
  }
  const result = validateAgainstSchema(parsed, AI_INTERACTION_SCHEMA);
  if (!result.ok) {
    throw new OutputValidationError("schema_violation", `交互行动输出不符合 Schema：${result.errors.join("；")}`);
  }
  const response = parsed as AIInteractionResponse;
  return {
    proposedEvents: Array.isArray(response.proposedEvents) ? response.proposedEvents : [],
    suggestedChoices: Array.isArray(response.suggestedChoices) ? response.suggestedChoices : undefined,
  };
}

/** 解析 + Schema 校验（单次模式） */
export function parseStoryResponse(raw: string): AIStoryResponse {
  const payload = extractJsonPayload(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new OutputValidationError("invalid_json", "AI 输出不是有效 JSON");
  }
  const result = validateAgainstSchema(parsed, AI_STORY_RESPONSE_SCHEMA);
  if (!result.ok) {
    throw new OutputValidationError("schema_violation", `AI 输出不符合 Schema：${result.errors.join("；")}`);
  }
  const response = parsed as AIStoryResponse;
  // 截断检测：narration 以未闭合结构结束且无 proposedEvents 时疑似截断
  if (response.narration.length >= 7900) {
    throw new OutputValidationError("truncated_output", "AI 输出可能被 Token 上限截断");
  }
  return response;
}

/** 完整校验：引用/知识/权限 */
/** 引用类键：AI 常写名字而不是 id，落地前尽量解析成 id（解析不到则原样保留，由引用检查给出原因） */
const NAME_RESOLVABLE_KEYS = new Set([
  "characterId",
  "targetId",
  "npcId",
  "subjectId",
  "locationId",
  "fromLocationId",
  "toLocationId",
  "itemId",
  "questId",
  "currencyId",
  "endingId",
  "factionId",
  "instanceId",
]);

/** 允许「字符串写的数字」自动转数字的键（AI 常见 `"amount": "25"`） */
const NUMERIC_KEYS = new Set([
  "amount", "delta", "quantity", "minutes", "hours", "current", "required", "toLevel", "fromLevel",
  "to", "from", "progress", "count", "turns", "value", "balanceAfter", "valueAfter", "totalAfter",
  "hpAfter", "dangerLevel", "travelMinutes", "level",
]);

/** 按「id → 名称」顺序在权威状态里查找引用（返回 id） */
export function resolveReferenceName(value: string, state: GameState): string | undefined {
  const entries = [
    ...state.characters.values(), ...state.world.locations, ...state.world.items,
    ...state.world.currencies, ...state.world.endings, ...state.world.factions,
    ...[...state.quests.values()].map(quest => ({ id: quest.id, name: quest.title })),
  ];
  const exact = entries.find(entry => entry.id === value);
  if (exact) return exact.id;
  const candidates = entries.filter(entry => entry.name.trim() === value);
  return candidates.length === 1 ? candidates[0].id : undefined;
}

/**
 * 宽进严出（给 AI 留空间）：在 schema 校验与引用检查**之前**做可修正的规范化——
 * ① 引用写成名字 → 解析成 id；② 缺 actorId → 补玩家；③ 字符串数字 → 数字；
 * ④ 丢掉 schema 未声明的多余字段（`additionalProperties:false` 会因此整条拒绝）。
 *
 * 原则：AI 的「小瑕疵」不该让整条提议被丢弃；真正的错误（引用确实不存在、数值越界）仍会被拦下。
 */
export function coerceProposedEvent(event: ProposedEvent, state: GameState): ProposedEvent {
  const player = [...state.characters.values()].find((c) => c.kind === "player");
  const payload: Record<string, unknown> = { ...event.payload };
  for (const [key, raw] of Object.entries(payload)) {
    if (NAME_RESOLVABLE_KEYS.has(key) && typeof raw === "string" && raw.trim()) {
      payload[key] = resolveReferenceName(raw.trim(), state) ?? raw;
      continue;
    }
    if (NUMERIC_KEYS.has(key) && typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) {
      payload[key] = Number(raw);
    }
  }
  const schema = eventTypeRegistry.schemaOf(event.type);
  const allowed = schema?.properties ? new Set(Object.keys(schema.properties)) : null;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!allowed || allowed.has(key)) cleaned[key] = value;
  }
  return { ...event, actorId: event.actorId ?? player?.id, targetIds: event.targetIds ?? [], payload: cleaned };
}

export function validateProposals(response: AIStoryResponse, state: GameState): ValidatedProposal {
  const proposedEvents: ProposedEvent[] = [];
  const rejected: ValidatedProposal["rejected"] = [];
  const decisions: ValidatedProposal["decisions"] = [];

  // 对话引用检查（允许写角色名：能解析就先解析成 id，解析不到才算问题）
  for (const line of response.dialogue ?? []) {
    if (!state.characters.has(line.characterId)) {
      const resolved = resolveReferenceName(line.characterId.trim(), state);
      if (resolved && state.characters.has(resolved)) {
        line.characterId = resolved;
        continue;
      }
      rejected.push({
        event: { type: "DIALOGUE_REFERENCE", payload: { characterId: line.characterId }, reason: "对话引用不存在的角色", importance: "B" },
        reason: `对话引用了不存在的角色：${line.characterId}`,
      });
    }
  }

  for (const [index, proposed] of response.proposedEvents.entries()) {
    const event: ProposedEvent = coerceProposedEvent(
      {
        type: proposed.type,
        actorId: proposed.actorId,
        targetIds: proposed.targetIds ?? [],
        payload: proposed.payload,
        reason: proposed.reason,
        // AI 提议的重要性为 0-1 连续值，映射到 S/A/B/C
        importance: proposed.importance >= 0.85 ? "S" : proposed.importance >= 0.6 ? "A" : proposed.importance >= 0.3 ? "B" : "C",
      },
      state,
    );

    // 1. 事件类型已登记
    const def = eventTypeRegistry.get(event.type);
    if (!def) {
      rejected.push({ event, reason: `未登记的事件类型：${event.type}`, index });
      continue;
    }
    // 2. 载荷 Schema
    const schemaCheck = validateAgainstSchema(event.payload, def.payloadSchema);
    if (!schemaCheck.ok) {
      rejected.push({ event, reason: `载荷不合法：${schemaCheck.errors.join("；")}`, index });
      continue;
    }
    // 3. 引用对象存在
    const refError = checkReferences(event, state);
    if (refError) {
      rejected.push({ event, reason: refError, index });
      continue;
    }
    // 4. 权限分级
    const decision = decidePermission(event, def.defaultTier, def.irreversible === true, state);
    decisions.push({ event, decision, index });
    if (decision.allowed) {
      proposedEvents.push(event);
    } else {
      rejected.push({ event, reason: decision.reason, index });
    }
  }

  return { response, proposedEvents, decisions, rejected };
}

/**
 * 载荷领域引用键（按事件类型选取，避免同名字段在无关事件里被误判）：
 * - item：物品定义；instance：物品实例（装备/消耗必须指向真实实例，防「凭空造物」）；
 * - currency：货币定义；ending：结局定义。
 */
const DOMAIN_REFERENCE_KEYS: Record<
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
 * 导出复用：proposal-verifier 在落地前以最新状态「再校验」时调用（AI 响应时的引用可能已失效）。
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
  // 任务引用
  const questId = event.payload.questId;
  if (typeof questId === "string" && questId && !state.quests.has(questId)) {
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

/** favorDelta 轻校验产物（供 store 转译成 FAVORABILITY_CHANGED 落地） */
export interface SanitizedFavorDelta {
  characterId: string;
  /** 累加并截断后的净变化，范围 [-MAX_RELATION_DELTA, MAX_RELATION_DELTA]，恒非 0 */
  delta: number;
  /** 变化理由（多条以「；」连接，超长截断到 200 字；缺省用兜底文案） */
  reason: string;
}

/**
 * favorDelta 轻校验：逐条**剔除**不合格项（不整份拒绝——坏一条不该拖垮整批好感度）。
 *
 * 规则：
 * - `characterId` 必须是已存在角色（复用 checkReferences 的「查权威状态」思路），且必须 `kind === "npc"`
 *   （不能给玩家/非 NPC 刷好感）；
 * - `delta` 必须是有限数（NaN/Infinity/非数值剔除），并截断到 `[-MAX_RELATION_DELTA, MAX_RELATION_DELTA]`；
 * - 同一 `characterId` 多条先**累加**、再截断到 ±MAX_RELATION_DELTA（防分条刷满）；
 * - `reason` 多条以「；」连接后截断到 200 字；
 * - 累加后净变化为 0 的条目不产出（没有态度变化就不该产生事件）。
 */
export function sanitizeFavorDelta(
  response: Pick<AIStoryResponse, "favorDelta">,
  state: Pick<GameState, "characters">,
): SanitizedFavorDelta[] {
  const clampDelta = (v: number): number => Math.min(MAX_RELATION_DELTA, Math.max(-MAX_RELATION_DELTA, v));
  // 先按 characterId 聚合（累加 delta、收集 reason），最后统一截断
  const merged = new Map<string, { delta: number; reasons: string[] }>();
  for (const item of response.favorDelta ?? []) {
    const char = state.characters.get(item.characterId);
    // 剔除：角色不存在 / 非 NPC（含玩家自己）
    if (!char || char.kind !== "npc") continue;
    // 剔除：delta 非有限数
    if (typeof item.delta !== "number" || !Number.isFinite(item.delta)) continue;
    const acc = merged.get(item.characterId) ?? { delta: 0, reasons: [] };
    acc.delta += clampDelta(item.delta); // 单条先截断到 ±10
    if (typeof item.reason === "string" && item.reason) acc.reasons.push(item.reason);
    merged.set(item.characterId, acc);
  }
  const out: SanitizedFavorDelta[] = [];
  for (const [characterId, acc] of merged) {
    const delta = clampDelta(acc.delta); // 同角色累加后再截断
    if (delta === 0) continue; // 净变化为 0：无态度变化，不产生事件
    out.push({
      characterId,
      delta,
      reason: acc.reasons.join("；").slice(0, 200) || "AI 判定好感度变化",
    });
  }
  return out;
}

/** 四级权限：auto / conditional / confirm / restricted */
function decidePermission(
  event: ProposedEvent,
  baseTier: EventPermissionDecision["tier"],
  irreversible: boolean,
  state: GameState,
): EventPermissionDecision {
  const rules = state.world.ruleset.eventLegality;
  if (irreversible && !rules.aiMayProposeIrreversibleEvents) {
    return {
      tier: "restricted",
      allowed: false,
      reason: "世界规则禁止 AI 提出不可逆事件",
      confirmPrompt: "该事件不可逆，但世界规则已禁止 AI 提议此类事件",
    };
  }
  if (baseTier === "auto") {
    return { tier: "auto", allowed: true, reason: "不改变权威状态的环境/对话类事件" };
  }
  if (baseTier === "conditional") {
    // 条件允许：普通 NPC 行动/一般物品/非关键任务进展——仍需规则引擎复核
    return { tier: "conditional", allowed: true, reason: "条件允许（规则引擎将复核前置条件）" };
  }
  if (baseTier === "confirm") {
    return { tier: "confirm", allowed: false, reason: "需要玩家确认", confirmPrompt: `AI 提议了重大事件：${event.type}（${event.reason}）` };
  }
  return {
    tier: "restricted",
    allowed: false,
    reason: "严格限制：不可逆结果必须满足明确规则或玩家确认策略",
    confirmPrompt: `AI 提议了不可逆事件：${event.type}（${event.reason}）`,
  };
}

/** 将 AI 建议的选择转为 GameAction（供玩家一键执行） */
export function suggestionToAction(choice: NonNullable<AIStoryResponse["suggestedChoices"]>[number], actorId: string): GameAction {
  return {
    id: `suggestion-${choice.id}`,
    turnId: "",
    type: choice.action.type,
    actorId: choice.action.actorId || actorId,
    targetIds: choice.action.targetIds ?? [],
    parameters: choice.action.parameters ?? {},
    source: "player",
    createdAt: Date.now(),
    rulesetVersion: 0,
  };
}

const PLAYER_CHOICE_TYPES = new Set([
  "move", "private_scene", "recruit_companion", "dismiss_companion", "summon_companion", "trade", "start_combat",
]);

/** Keep only concrete, currently plausible built-in choices; execution still goes through the engine. */
export function sanitizeActionChoices(choices: unknown, state: GameState): AiActionChoice[] {
  const player = findPlayer(state);
  if (!player || !Array.isArray(choices)) return [];
  const valid: AiActionChoice[] = [];
  for (const raw of choices) {
    if (!raw || typeof raw !== "object") continue;
    const choice = raw as Record<string, unknown>;
    const action = choice.action && typeof choice.action === "object" ? choice.action as Record<string, unknown> : null;
    const type = typeof action?.type === "string" ? action.type : "";
    const text = typeof choice.text === "string" ? choice.text.trim().slice(0, 100) : "";
    const id = typeof choice.id === "string" ? choice.id.trim().slice(0, 64) : "";
    const parameters = action?.parameters && typeof action.parameters === "object" && !Array.isArray(action.parameters)
      ? action.parameters as Record<string, unknown>
      : {};
    const targetIds = Array.isArray(action?.targetIds)
      ? [...new Set(action.targetIds.filter((value): value is string => typeof value === "string"))].slice(0, 4)
      : [];
    if (!id || !text || !PLAYER_CHOICE_TYPES.has(type)) continue;
    const npcTargets = targetIds.map((targetId) => state.characters.get(targetId));
    const presentNpc = (idValue: unknown): boolean => {
      const target = typeof idValue === "string" ? state.characters.get(idValue) : undefined;
      return !!target && target.kind === "npc" && target.alive && target.locationId === player.locationId;
    };
    if (type === "move") {
      const destination = String(parameters.toLocationId ?? "");
      const connected = state.world.connections.some((connection) =>
        (connection.fromId === player.locationId && connection.toId === destination) ||
        (connection.bidirectional && connection.fromId === destination && connection.toId === player.locationId),
      );
      if (!connected || !state.world.locations.some((location) => location.id === destination)) continue;
    } else if (type === "private_scene") {
      const name = typeof parameters.name === "string" ? parameters.name.trim() : "";
      if (targetIds.length !== 1 || !presentNpc(targetIds[0]) || !name || name.length > 30) continue;
      parameters.name = name;
    } else if (type === "recruit_companion") {
      const characterId = String(parameters.characterId ?? targetIds[0] ?? "");
      const target = state.characters.get(characterId);
      if (!presentNpc(characterId) || !target || state.party.includes(target.id)) continue;
      parameters.characterId = characterId;
    } else if (type === "dismiss_companion" || type === "summon_companion") {
      const characterId = String(parameters.characterId ?? targetIds[0] ?? "");
      if (!state.party.includes(characterId)) continue;
      parameters.characterId = characterId;
    } else if (type === "trade") {
      if (targetIds.length !== 1 || !presentNpc(targetIds[0])) continue;
    } else if (type === "start_combat") {
      if (targetIds.length === 0 || npcTargets.some((target) =>
        !target || target.kind !== "npc" || !target.alive || target.locationId !== player.locationId || state.party.includes(target.id),
      )) continue;
    }
    valid.push({ id, text, action: { type, actorId: player.id, targetIds, parameters } });
    if (valid.length >= 4) break;
  }
  return valid;
}
