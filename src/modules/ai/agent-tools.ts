import type { GameState } from "@/modules/engine/game-state";
import type { AIStoryResponse, AiConfig, MemoryRecord, ProposedEvent, ToolDefinition } from "@/types";
import { cloneGameState, applyEvents, serializeState } from "@/modules/engine/game-state";
import { findPlayer } from "@/modules/engine/state-utils";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { validateProposals, type ValidatedProposal } from "./output-validator";
import { validateAgainstSchema } from "@/modules/engine/schema-validator";
import { memoryService } from "@/modules/memory/memory-service";
import { memoryVisibilityIssue } from "@/modules/memory/retrieval-engine";
import { resolveMemoryPreset, type EffectiveMemoryPreset } from "@/modules/memory/memory-settings";
import { eventsRepository } from "@/db/repositories/events-repository";
import { agentQueryCache } from "./agent-cache";
import { stableStringify } from "@/utils/stable-stringify";
import { fnv1a32Hex } from "@/utils/hash";
import { modelNameForTask } from "./ai-config-resolver";
import { estimateTokens } from "./context-builder";
import type { AgentBudget, AgentToolset } from "./agent-runtime";

const str = { type: "string", maxLength: 200 };
const strings = { type: "array", items: str, maxItems: 12 };
const page = { offset: { type: "integer", minimum: 0, maximum: 100000 }, limit: { type: "integer", minimum: 1, maximum: 20 } };
/**
 * C15：单个工具结果的 Token 上限（语言感知）。
 * 旧判定用裸字符数 >12000：对中文（≈1 token/字）恰好等价 12000 token，对英文（≈0.3 token/字）则只≈3600 token，
 * 语言不一致。改用 estimateTokens 后统一以 Token 计，保留 12000 这一既有上限口径（中文行为不变，
 * 例如 read_memories 的 4000 字分块、search_memories 的整页仍能返回）；英文结果上限相应放宽到等 Token 量，
 * 真正的上下文溢出仍由 Agent 预算的 contextWindow 检查兜底。
 */
const TOOL_RESULT_TOKEN_LIMIT = 12000;

/**
 * 记忆工具预算（#23 接线）。
 * 旧实现硬编码 topK=100 / 搜索切片 600 字 / 单条分块 4000 字，与世界记忆预设（retrievalTopK、
 * maxContextTokens、memoryRatio）完全脱钩：低配世界会白耗 token，高配世界又读不到足够证据。
 * 改为统一从 `memoryService.getEffectivePreset()`（未加载时回退到 `resolveMemoryPreset(world.memoryConfig)`）推导。
 */
export interface MemoryToolBudget {
  /** 检索候选上限（= preset.retrievalTopK） */
  topK: number;
  /** search_memories 未显式传 limit 时的默认页大小 */
  pageLimit: number;
  /** search_memories 每条摘要视图的字符切片 */
  searchChars: number;
  /** read_memories 单条内容的字符分块 */
  readChars: number;
}

function clampBudget(value: number, min: number, max: number): number {
  const safe = Number.isFinite(value) ? value : min;
  return Math.min(max, Math.max(min, Math.round(safe)));
}

export function memoryToolBudget(state: GameState, preset?: EffectiveMemoryPreset | null): MemoryToolBudget {
  const effective = preset ?? memoryService.getEffectivePreset()
    ?? resolveMemoryPreset(state.world.memoryConfig, state.world.memoryConfig.contextBudget.maxContextTokens);
  const budgetConfig = state.world.memoryConfig.contextBudget;
  const memoryRatio = budgetConfig.memoryRatio > 0 ? budgetConfig.memoryRatio : 0.3;
  // 沿用 context-builder 的「1 token ≈ 2 字符」口径，得到记忆层可用字符总量
  const layerChars = Math.max(600, Math.floor(effective.maxContextTokens * memoryRatio * 2));
  const topK = clampBudget(effective.retrievalTopK, 1, 100);
  return {
    topK,
    // 工具分页上限固定 20（schema 约束）；预设更大时也只能一页 20 条
    pageLimit: clampBudget(topK, 1, 20),
    // 整页切片总量不超记忆层预算：topK 越大每条越短
    searchChars: clampBudget(layerChars / topK, 200, 4000),
    // 按 ID 精读是证据核实，给记忆层 1/4 的单条上限
    readChars: clampBudget(layerChars, 1000, 4000),
  };
}

function tool(name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDefinition {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } };
}
export const WORLD_TOOLS = [
  tool("search_memories", "按关键词与主体检索记忆，返回事实类型、来源事件；NPC 只能读自己知道的记忆。", { query: str, entityIds: strings, semantic: { type: "boolean" }, ...page }),
  tool("read_memories", "按精确记忆 ID 读取可访问记忆；长内容用 contentOffset 继续读取。", { ids: strings, contentOffset: { type: "integer", minimum: 0, maximum: 1000000 } }, ["ids"]),
  tool("read_events", "按精确来源事件 ID 查证，不能读其他时间线或未来事件。", { ids: strings }, ["ids"]),
  tool("search_entities", "查询角色、地点、物品定义、物品实例、任务、阵营、货币；重名返回候选。", { query: str, kind: { type: "string", enum: ["character", "location", "item", "instance", "quest", "faction", "currency"] }, ownerId: str, locationId: str, ...page }),
  tool("read_entity", "按类型和 ID 读取实体。item 是定义，instance 是实例。大对象可用 path（相对JSON Pointer，如 /alive）按字段读取。", { path: str, kind: { type: "string", enum: ["character", "location", "item", "instance", "quest", "faction", "currency"] }, id: str }, ["kind", "id"]),
  tool("read_world", "读取世界规则、剧情基线、路线或 settings（geography 地理、socialStructure 社会结构、attributeDefinitions 属性定义）。大对象可用 path（相对JSON Pointer，如 /formulas/maxHp）按字段读取；路线支持分页。", { path: str, section: { type: "string", enum: ["rules", "lore", "story", "routes", "settings"] }, locationId: str, ...page }, ["section"]),
  tool("event_schema", "查看可提议事件类型；指定 type 时返回完整载荷 Schema 和权限。", { type: str, ...page }),
  tool("reserve_id", "为新建角色、地点、物品定义或物品实例分配本地 ID；不创建世界实体。相同 key 始终返回相同 ID。", { kind: { type: "string", enum: ["character", "location", "item", "instance"] }, key: str }, ["kind", "key"]),
  tool("preview_events", "只读顺序校验与预演候选事件。允许后续引用已通过的新增实体，拒绝项不会变成事实。", { events: { type: "array", maxItems: 20, items: { type: "object" } } }, ["events"]),
].sort((a, b) => a.function.name.localeCompare(b.function.name));

/** Validate sequentially against an isolated copy so newly created IDs can be referenced. */
export function previewAgentEvents(response: AIStoryResponse, base: GameState): { validated: ValidatedProposal; state: GameState } {
  let state = cloneGameState(base);
  const combined: ValidatedProposal = { response, proposedEvents: [], decisions: [], rejected: [] };
  for (let index = 0; index < response.proposedEvents.length; index++) {
    const value = response.proposedEvents[index];
    const result = validateProposals({ narration: "", proposedEvents: [structuredClone(value)] }, state);
    const decision = result.decisions[0];
    if (!decision?.decision.allowed) {
      combined.decisions.push(...result.decisions.map(item => ({ ...item, index })));
      combined.rejected.push(...result.rejected.map(item => ({ ...item, index })));
      continue;
    }
    if (combined.proposedEvents.length >= base.world.ruleset.eventLegality.maxAiProposedEventsPerTurn) {
      combined.rejected.push({ event: decision.event, index, reason: "超过回合事件上限" }); continue;
    }
    const event = structuredClone(decision.event);
    const checked = verifyProposalEvent(event, state);
    if (!checked.ok) { combined.rejected.push({ event, index, reason: checked.reason }); continue; }
    // Clamped payloads live in the returned copy; the input event is never mutated.
    const verified = checked.patchedEvent ?? event;
    // Never let a rejected reducer leave partial changes in the next event's preview.
    const next = cloneGameState(state);
    try {
      applyEvents(next, [{ ...verified, targetIds: verified.targetIds ?? [], id: `preview-${index}`, timelineId: state.timelineId,
        turnId: "preview", seq: state.lastEventSeq + index + 1, occurredAt: state.worldTime,
        sourceActionId: "preview", rulesetVersion: state.rulesetVersion }]);
      state = next;
      combined.proposedEvents.push(verified);
      combined.decisions.push({ ...decision, event: verified, index });
    } catch (error) { combined.rejected.push({ event: verified, index, reason: (error as Error).message }); }
  }
  return { validated: combined, state };
}

export function createWorldTools(input: {
  state: GameState; role: "dialogue" | "npcAgency" | "interaction" | "narration" | "world-validation";
  config?: AiConfig; budget?: AgentBudget; signal?: AbortSignal; turnId?: string;
  characterIds?: string[]; reservedIds?: Map<string, string>;
  preview?: (events: ProposedEvent[]) => GameState;
}): AgentToolset {
  const { state, role } = input;
  const restricted = role === "dialogue" || role === "npcAgency";
  const player = findPlayer(state);
  const actors = (input.characterIds ?? []).map(id => state.characters.get(id)).filter(c => !!c);
  const knownEventIds = new Set(actors.flatMap(c => c.knowledge.map(k => k.sourceEventId)));
  const knownFactIds = new Set(actors.flatMap(c => c.knowledge.map(k => k.factId)));
  const reservations = input.reservedIds ?? new Map<string, string>();
  const snapshotHash = fnv1a32Hex(stableStringify(serializeState(state)));
  const scope = `${state.worldId}|${state.timelineId}|${state.lastEventSeq}|${state.rulesetVersion}|${state.world.updatedAt}|${memoryService.index.Version}|${role}|${(input.characterIds ?? []).slice().sort().join(",")}|${snapshotHash}|${input.config?.aiEmbeddings ? `${input.config.apiBaseUrl}:${modelNameForTask(input.config, "embedding")}` : "lexical"}`;
  const memoryScope = { worldId: state.worldId, timelineId: state.timelineId, currentSeq: state.lastEventSeq, currentWorldTime: state.worldTime };
  const visibleMemory = (m: MemoryRecord) => !memoryVisibilityIssue(m, memoryScope)
    && (!restricted || knownFactIds.has(m.id) || m.sourceEventIds.some(id => knownEventIds.has(id)));
  const visibleCharacter = (id: string) => !restricted || actors.some(actor => actor.id === id || (actor.locationId === state.characters.get(id)?.locationId));
  // The player's discovered map is not evidence of what another character knows.
  // A knowledge record can name an entity directly, or point to an active,
  // same-timeline memory whose structured entity references name it.
  const actorKnowsEntity = (id: string) => actors.some(actor => actor.knowledge.some(knowledge => {
    // A rumor or speculation cannot authorize a read of the authoritative map.
    if (knowledge.knowledgeKind !== "certain") return false;
    if (knowledge.factId === id) return true;
    const memory = memoryService.index.get(knowledge.factId);
    return !!memory && visibleMemory(memory) && memory.factKind === "certain"
      && (memory.subjectIds.includes(id) || memory.relatedEntityIds.includes(id));
  }));
  const visibleLocation = (id: string) => !restricted || actors.some(actor => actor.locationId === id) || actorKnowsEntity(id);
  const entityList = (kind: string): Array<{ id: string; name: string; data: unknown; path: string }> => {
    switch (kind) {
      case "character": return [...state.characters.values()].filter(c => visibleCharacter(c.id)).map(c => ({ id: c.id, name: c.name,
        data: restricted ? { id: c.id, name: c.name, description: c.description, alive: c.alive, locationId: c.locationId,
          ...(actors.some(a => a.id === c.id) ? { personality: c.personality, knowledge: c.knowledge, inventory: c.inventory, relationships: c.relationships } : {}) } : c,
        path: `/entities/character/${escapePointer(c.id)}` }));
      case "location": return state.world.locations.filter(l => visibleLocation(l.id)).map(l => ({ id: l.id, name: l.name, data: l, path: `/entities/location/${escapePointer(l.id)}` }));
      case "item": return state.world.items.map(i => ({ id: i.id, name: i.name, data: i, path: `/entities/item/${escapePointer(i.id)}` }));
      case "instance": return [...state.itemInstances.values()].filter(i => !restricted || actors.some(a => a.id === i.ownerId) || (i.locationId && actors.some(a => a.locationId === i.locationId))).map(i => ({ id: i.id, name: state.world.items.find(d => d.id === i.itemId)?.name ?? i.itemId, data: i, path: `/entities/instance/${escapePointer(i.id)}` }));
      case "quest": return restricted ? [] : [...state.quests.values()].map(q => ({ id: q.id, name: q.title, data: q, path: `/entities/quest/${escapePointer(q.id)}` }));
      case "faction": return state.world.factions.map(f => ({ id: f.id, name: f.name, data: f, path: `/entities/faction/${escapePointer(f.id)}` }));
      case "currency": return state.world.currencies.map(c => ({ id: c.id, name: c.name, data: c, path: `/entities/currency/${escapePointer(c.id)}` }));
      default: return [];
    }
  };
  const definitions = WORLD_TOOLS.filter(t => (!restricted && role !== "narration" && role !== "world-validation") || !["reserve_id", "preview_events"].includes(t.function.name)).map(t => restricted ? { ...t, function: { ...t.function,
    description: `${t.function.description}${actors.length > 1 ? " 必须指定当前角色 characterId。" : " 可指定当前角色 characterId。"}`,
    parameters: { ...t.function.parameters, properties: { ...(t.function.parameters.properties as object), characterId: str },
      required: actors.length > 1 ? [...(Array.isArray(t.function.parameters.required) ? t.function.parameters.required : []), "characterId"] : t.function.parameters.required } } } : t);
  async function execute(name: string, args: Record<string, unknown>): Promise<unknown> {
    const definition = definitions.find(t => t.function.name === name);
    if (!definition) return { error: "unknown_tool" };
    if (restricted && actors.length > 1 && !args.characterId) return { error: "character_required", detail: "请指定当前扮演的 characterId，不能合并不同角色的知识" };
    const check = validateAgainstSchema(args, definition.function.parameters as unknown as import("@/types").JsonSchema);
    if (!check.ok || Object.keys(args).some(key => !(definition.function.parameters.properties as Record<string, unknown>)[key])) return { error: "invalid_arguments", detail: check.errors };
    if (Object.values(args).some(v => Array.isArray(v) && v.length > 20)) return { error: "invalid_arguments", detail: "最多20项" };
    const selected = restricted ? actors.filter(a => args.characterId ? a.id === args.characterId : actors.length === 1) : actors;
    if (restricted && selected.length !== 1) return { error: "character_required", detail: "请指定当前扮演的 characterId，不能合并不同角色的知识" };
    if (restricted && actors.length > 1) return createWorldTools({ ...input, characterIds: [selected[0].id] }).execute(name, args);
    const actorEventIds = new Set(selected.flatMap(a => a.knowledge.map(k => k.sourceEventId)));
    const actorFactIds = new Set(selected.flatMap(a => a.knowledge.map(k => k.factId)));
    const canReadMemory = (m: MemoryRecord) => visibleMemory(m) && (!restricted || actorFactIds.has(m.id) || m.sourceEventIds.some(id => actorEventIds.has(id)));
    const limit = Math.min(20, Math.max(1, Number(args.limit) || 8));
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const paged = (all: unknown[], pageLimit = limit) => ({ items: all.slice(offset, offset + pageLimit), nextOffset: offset + pageLimit < all.length ? offset + pageLimit : null, total: all.length });
    // 记忆类工具的分页与切片全部来自世界记忆预设，不再硬编码。
    const memoryBudget = memoryToolBudget(state);
    const compute = async () => {
      switch (name) {
        case "search_memories": {
          const query = { worldId: state.worldId, timelineId: state.timelineId,
            entityIds: Array.isArray(args.entityIds) ? args.entityIds as string[] : [],
            keywords: String(args.query ?? "").split(/\s+/).filter(Boolean), questIds: [], locationIds: [],
            currentSeq: state.lastEventSeq, currentWorldTime: state.worldTime, topK: memoryBudget.topK };
          const result = input.config?.aiEmbeddings && args.semantic !== false
            ? await memoryService.searchWithEmbeddings(query, input.config, input.turnId, { budget: input.budget, signal: input.signal })
            : memoryService.search(query);
          // 模型显式指定 limit 时尊重它（仍受 schema 上限 20 约束）；缺省用预设页大小。
          const pageSize = Number(args.limit) ? limit : memoryBudget.pageLimit;
          return paged(result.hits.map(hit => hit.memory).filter(canReadMemory).map(m => memoryView(m, 0, memoryBudget.searchChars)), pageSize);
        }
        case "read_memories": return (args.ids as string[]).map(id => {
          const m = memoryService.index.get(id); return m && canReadMemory(m) ? memoryView(m, Number(args.contentOffset) || 0, memoryBudget.readChars) : { id, error: "not_found_or_not_visible" };
        });
        case "read_events": return Promise.all((args.ids as string[]).map(async id => {
          const event = await eventsRepository.get(id);
          return event && event.timelineId === state.timelineId && event.seq <= state.lastEventSeq && (!restricted || actorEventIds.has(id)) ? { ...event, evidencePath: `/events/${escapePointer(event.id)}` } : { id, error: "not_found_or_not_visible" };
        }));
        case "search_entities": {
          const kinds = args.kind ? [String(args.kind)] : ["character", "location", "item", "instance", "quest", "faction", "currency"];
          const query = String(args.query ?? "").trim().toLocaleLowerCase();
          return paged(kinds.flatMap(kind => entityList(kind).filter(e => (!query || e.id.toLocaleLowerCase().includes(query) || e.name.toLocaleLowerCase().includes(query))
            && (!args.ownerId || (e.data as Record<string, unknown>).ownerId === args.ownerId)
            && (!args.locationId || (e.data as Record<string, unknown>).locationId === args.locationId))
            .map(e => ({ kind, id: e.id, name: e.name, evidencePath: e.path, ...(kind === "instance" ? { itemId: (e.data as Record<string, unknown>).itemId, ownerId: (e.data as Record<string, unknown>).ownerId } : {}) }))));
        }
        case "read_entity": {
          const entity = entityList(String(args.kind)).find(e => e.id === args.id);
          return entity ? { kind: args.kind, ...selectPath(entity.data, entity.path, args.path) } : { error: "not_found_or_not_visible" };
        }
        case "read_world": {
          const section = String(args.section);
          if (section === "routes") {
            // Knowing both endpoints alone does not establish knowledge of a secret route.
            return paged(state.world.connections.map((connection, index) => ({ connection, index }))
              .filter(({ connection: c }) => (!restricted || (actorKnowsEntity(c.id) && visibleLocation(c.fromId) && visibleLocation(c.toId)))
                && (!args.locationId || c.fromId === args.locationId || c.toId === args.locationId))
              .map(({ connection, index }) => ({ ...connection, evidencePath: `/world/connections/${index}` })));
          }
          if (section === "settings") {
            const settings = { geography: state.world.geography, socialStructure: state.world.socialStructure, attributeDefinitions: state.world.attributeDefinitions };
            if (args.path) return selectPath(settings, "/world", args.path);
            // Authorize only the returned setting paths, never the entire world object.
            return { items: Object.entries(settings).map(([field, data]) => ({ field, data, evidencePath: `/world/${field}` })) };
          }
          if (restricted && section === "story") return { error: "not_visible" };
          if (restricted && section === "lore") return { data: { naturalLaws: state.world.lore.naturalLaws, supernaturalRules: state.world.lore.supernaturalRules, techLevel: state.world.lore.techLevel } };
          return selectPath(section === "rules" ? state.world.ruleset : section === "lore" ? state.world.lore : state.world.story, `/world/${section === "rules" ? "ruleset" : section}`, args.path);
        }
        case "event_schema": {
          if (args.type) {
            const event = eventTypeRegistry.get(String(args.type));
            return event ? { type: event.type, description: event.description, payloadSchema: event.payloadSchema, defaultTier: event.defaultTier, irreversible: event.irreversible } : { error: "not_found" };
          }
          return paged(eventTypeRegistry.list().map(e => ({ type: e.type, description: e.description, tier: e.defaultTier })));
        }
        case "reserve_id": {
          const key = `${args.kind}:${args.key}`;
          if (!reservations.has(key)) reservations.set(key, `agent-${crypto.randomUUID()}`);
          return { id: reservations.get(key), kind: args.kind, persisted: false };
        }
        case "preview_events": {
          const response = { narration: "", proposedEvents: args.events as AIStoryResponse["proposedEvents"] };
          const preview = previewAgentEvents(response, state);
          const predicted = input.preview ? input.preview(preview.validated.proposedEvents) : preview.state;
          return { accepted: preview.validated.proposedEvents, pending: preview.validated.decisions.filter(d => d.decision.tier === "confirm"), rejected: preview.validated.rejected,
            scene: compactScene(predicted), persisted: false };
        }
      }
    };
    // Reservations and previews are run-local; never share them between turns.
    const data = ["reserve_id", "preview_events"].includes(name) ? await compute() : await agentQueryCache.get(`${scope}|${name}|${stableStringify(args)}`, compute);
    const encoded = JSON.stringify(data);
    // Do not truncate JSON or silently conceal facts. Caller can narrow the query.
    // C15：用 estimateTokens 替代裸字符数判定（语言感知，与上下文 Token 占用对齐）。
    return estimateTokens(encoded) > TOOL_RESULT_TOKEN_LIMIT ? { version: state.lastEventSeq, error: "result_too_large", detail: "请缩小查询范围或按 ID 读取" }
      : { version: state.lastEventSeq, worldId: state.worldId, timelineId: state.timelineId, data };
  }
  return { definitions, execute };
}
/** 单条记忆视图：offset/limit 由调用侧按记忆预设传入（默认分块见 memoryToolBudget.readChars）。 */
function memoryView(m: MemoryRecord, offset = 0, limit = 4000) {
  return { id: m.id, content: m.content.slice(offset, offset + limit), nextContentOffset: offset + limit < m.content.length ? offset + limit : null, subjectIds: m.subjectIds, factKind: m.factKind,
    confidence: m.confidence, sourceEventIds: m.sourceEventIds, importanceLevel: m.importanceLevel };
}
export function compactScene(state: GameState) {
  const player = findPlayer(state);
  const location = state.world.locations.find((item) => item.id === player?.locationId);
  return { worldTime: state.worldTime, location: location ? { id: location.id, name: location.name, description: location.description,
    privateScene: location.privateScene ? { active: true, originId: location.privateScene.originId, participantIds: location.privateScene.participantIds } : undefined } : null,
    player: player ? { id: player.id, name: player.name, alive: player.alive, locationId: player.locationId,
    hp: player.hp, mp: player.mp, stamina: player.stamina } : null,
    presentCharacters: [...state.characters.values()].filter(c => c.locationId === player?.locationId).map(c => ({ id: c.id, name: c.name, alive: c.alive })),
    party: state.party, activeQuests: [...state.quests.values()].filter(q => q.status === "active").map(q => ({ id: q.id, title: q.title, stage: q.stage })) };
}
export function escapePointer(value: string): string { return value.replace(/~/g, "~0").replace(/\//g, "~1"); }

/** Field selection uses own properties only; it never evaluates model-provided paths. */
function selectPath(data: unknown, root: string, pointer: unknown): Record<string, unknown> {
  if (pointer === undefined || pointer === "") return { data, evidencePath: root };
  if (typeof pointer !== "string" || !pointer.startsWith("/")) return { error: "invalid_path" };
  let selected = data;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!selected || typeof selected !== "object" || !Object.hasOwn(selected, key)) return { error: "not_found" };
    selected = (selected as Record<string, unknown>)[key];
  }
  return { data: selected, evidencePath: root + pointer };
}
