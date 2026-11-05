import { runAgent, AgentBudget } from "./agent-runtime";
import { createWorldTools, compactScene, escapePointer } from "./agent-tools";
import { runtimePrefix } from "./agent-prompts";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import type { AiConfig, AIStoryResponse, WorldValidationFinding, ProposalOrigin } from "@/types";
import type { GameAction } from "@/types/events";
import type { GameState } from "@/modules/engine/game-state";
import { createAdapter } from "./providers/adapter-registry";
import { resolveApiKey } from "./secure-config";
import { extractJsonPayload } from "./output-schema";
import { toAiError } from "./error-classifier";
import { WORLD_VALIDATION_SKILLS } from "./world-validation-skills";

export const WORLD_VALIDATION_PROMPT_VERSION = "world-validation-v2";

export interface WorldValidationResult {
  findings: WorldValidationFinding[];
  error?: string;
}

function currentAuthoritySnapshot(state: GameState): Record<string, unknown> {
  const player = [...state.characters.values()].find((character) => character.kind === "player");
  return {
    world: {
      name: state.world.name,
      description: state.world.description,
      era: state.world.era,
      geography: state.world.geography,
      socialStructure: state.world.socialStructure,
      style: state.world.style,
      customStyle: state.world.customStyle,
      lore: state.world.lore,
      story: state.world.story,
      ruleset: state.world.ruleset,
      attributeDefinitions: state.world.attributeDefinitions,
      skills: state.world.skills,
      classes: state.world.classes,
      races: state.world.races,
      locations: state.world.locations,
      connections: state.world.connections,
      factions: state.world.factions,
      items: state.world.items,
      currencies: state.world.currencies,
      quests: state.world.quests,
      endings: state.world.endings,
      npcRoster: state.world.npcs,
      dynamicLocations: state.dynamicLocations,
      dynamicConnections: state.dynamicConnections,
      dynamicItems: state.dynamicItems,
    },
    current: {
      // Keep the compact scene's exact paths and ordering: those are the values
      // the validator receives and may cite without an additional tool query.
      ...compactScene(state),
      worldTime: state.worldTime,
      turnCount: state.turnCount,
      player: player ? {
        id: player.id,
        name: player.name,
        alive: player.alive,
        locationId: player.locationId,
        hp: player.hp,
        mp: player.mp,
        stamina: player.stamina,
        inventory: player.inventory,
        attributes: player.finalAttributes,
        skills: player.skills,
        statusEffects: player.statusEffects,
        equipment: player.equipment,
      } : null,
      characters: [...state.characters.values()].map((character) => ({
        id: character.id,
        name: character.name,
        kind: character.kind,
        alive: character.alive,
        locationId: character.locationId,
        hp: character.hp,
        maxHp: character.maxHp,
        mp: character.mp,
        stamina: character.stamina,
        attributes: character.finalAttributes,
        skills: character.skills,
        statusEffects: character.statusEffects,
        equipment: character.equipment,
        inventory: character.inventory,
        knowledge: character.knowledge,
      })),
      party: state.party,
      items: [...state.itemInstances.values()].map((item) => ({
        id: item.id,
        itemId: item.itemId,
        ownerId: item.ownerId,
        containerId: item.containerId,
        locationId: item.locationId,
        quantity: item.quantity,
        durability: item.durability,
      })),
      locations: [...state.locationRuntime.values()].map((location) => ({
        locationId: location.locationId,
        discovered: location.discovered,
        visitedCount: location.visitedCount,
        occurredEventIds: location.occurredEventIds,
      })),
      quests: [...state.quests.values()].map((quest) => ({
        id: quest.id,
        status: quest.status,
        stage: quest.stage,
        objectives: quest.objectives,
      })),
      promises: state.promises,
      factionRelations: state.factionRelations,
      currentEndingId: state.currentEndingId,
    },
  };
}

function resolveEvidencePath(authority: unknown, pointer: string): unknown {
  if (!pointer.startsWith("/")) return undefined;
  let value: unknown = authority;
  for (const rawSegment of pointer.slice(1).split("/")) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!value || typeof value !== "object") return undefined;
    if (Array.isArray(value)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0) return undefined;
      value = value[index];
    } else {
      if (!Object.hasOwn(value, segment)) return undefined;
      value = (value as Record<string, unknown>)[segment];
    }
  }
  return value;
}

function parseFindings(content: string, authority: unknown, proposalCount = 0): WorldValidationFinding[] {
  const parsed = JSON.parse(extractJsonPayload(content)) as { findings?: unknown };
  if (!Array.isArray(parsed.findings)) throw new Error("校验结果缺少 findings 数组");
  return parsed.findings.slice(0, 20).flatMap((value): WorldValidationFinding[] => {
    if (!value || typeof value !== "object") return [];
    const item = value as Record<string, unknown>;
    const detail = typeof item.detail === "string" ? item.detail.trim().slice(0, 500) : "";
    if (!detail) return [];
    const evidencePath = typeof item.evidencePath === "string" ? item.evidencePath.trim() : "";
    const actualEvidence = evidencePath ? resolveEvidencePath(authority, evidencePath) : undefined;
    const validEvidence = actualEvidence !== undefined
      && (actualEvidence === null || ["string", "number", "boolean"].includes(typeof actualEvidence))
      && JSON.stringify(actualEvidence) === JSON.stringify(item.evidenceValue);
    const severity = item.severity === "hard" && validEvidence ? "hard" : "uncertain";
    const target = ["narration", "dialogue", "proposal", "turn"].includes(String(item.target))
      ? item.target as WorldValidationFinding["target"]
      : "turn";
    return [{
      severity,
      target,
      ...(target === "proposal" && Number.isInteger(item.proposalIndex) && Number(item.proposalIndex) >= 0 && Number(item.proposalIndex) < proposalCount
        ? { proposalIndex: Number(item.proposalIndex) } : {}),
      kind: typeof item.kind === "string" ? item.kind.trim().slice(0, 80) : "unspecified",
      detail,
      evidence: validEvidence ? `${evidencePath} = ${JSON.stringify(actualEvidence)}`.slice(0, 400) : "",
      ...(typeof item.correction === "string" && item.correction.trim()
        ? { correction: item.correction.trim().slice(0, 400) }
        : {}),
    }];
  });
}

export async function validateCurrentTurnWithAgent(input: {
  state: GameState; action: GameAction; response: AIStoryResponse; config: AiConfig; signal?: AbortSignal; budget?: AgentBudget; proposalOrigins?: ProposalOrigin[];
}): Promise<WorldValidationResult> {
  const { state, action, response, config } = input;
  const scene = compactScene(state);
  // Full authority stays local. The model receives only a compact snapshot plus query tools.
  const authority = currentAuthoritySnapshot(state);
  authority.entities = {
    character: Object.fromEntries(state.characters), location: Object.fromEntries(state.world.locations.map(v => [v.id, v])),
    instance: Object.fromEntries(state.itemInstances), item: Object.fromEntries(state.world.items.map(v => [v.id, v])),
    quest: Object.fromEntries(state.quests), faction: Object.fromEntries(state.world.factions.map(v => [v.id, v])),
    currency: Object.fromEntries(state.world.currencies.map(v => [v.id, v])),
  };
  const supplied = { world: { name: state.world.name, lore: { naturalLaws: state.world.lore.naturalLaws, supernaturalRules: state.world.lore.supernaturalRules } }, current: scene };
  // Authorize only scalar values actually sent to the model. Parent object paths
  // must not implicitly authorize omitted sibling fields in the full authority.
  const evidencePaths = new Set<string>();
  const addEvidence = (value: unknown, path: string): void => {
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) { evidencePaths.add(path); return; }
    if (Array.isArray(value)) value.forEach((item, index) => addEvidence(item, `${path}/${index}`));
    else if (value && typeof value === "object") Object.entries(value).forEach(([key, item]) => addEvidence(item, `${path}/${escapePointer(key)}`));
  };
  addEvidence(supplied, "");
  const budget = input.budget ?? new AgentBudget(config.agentConfig, config.maxOutputTokens);
  const baseTools = createWorldTools({ state, role: "world-validation", config, budget, signal: input.signal, turnId: action.turnId });
  const tools = { definitions: baseTools.definitions.filter(t => !["reserve_id", "preview_events"].includes(t.function.name)), execute: async (name: string, args: Record<string, unknown>) => {
    const result = await baseTools.execute(name, args);
    const data = result && typeof result === "object" ? (result as { data?: unknown }).data : undefined;
    const record = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    if (name === "read_events") {
      const events = data;
      if (Array.isArray(events)) {
        const ledger = (authority.events ??= Object.create(null)) as Record<string, unknown>;
        for (const value of events) {
          const event = record(value);
          if (event && typeof event.id === "string" && typeof event.seq === "number" && event.timelineId === state.timelineId) {
            ledger[event.id] = event;
            addEvidence(event, `/events/${escapePointer(event.id)}`);
          }
        }
      }
    }
    // Only recognize the tool's known result envelope, never arbitrary nested
    // fields named evidencePath from world data, event payloads or plugins.
    const envelope = record(data);
    if (name === "read_entity" && envelope && Object.hasOwn(envelope, "data") && typeof args.kind === "string" && typeof args.id === "string") {
      const path = `/entities/${escapePointer(args.kind)}/${escapePointer(args.id)}${typeof args.path === "string" ? args.path : ""}`;
      if (envelope.evidencePath === path) addEvidence(envelope.data, path);
    } else if (name === "search_entities" && Array.isArray(envelope?.items)) {
      for (const value of envelope.items) {
        const item = record(value);
        if (!item || typeof item.kind !== "string" || typeof item.id !== "string") continue;
        const path = `/entities/${escapePointer(item.kind)}/${escapePointer(item.id)}`;
        if (item.evidencePath === path) addEvidence(Object.fromEntries(Object.entries(item).filter(([key]) => !["evidencePath", "kind"].includes(key))), path);
      }
    } else if (name === "read_world" && envelope) {
      if (args.section === "routes" && Array.isArray(envelope.items)) {
        for (const value of envelope.items) {
          const item = record(value);
          if (!item || typeof item.evidencePath !== "string") continue;
          const match = /^\/world\/connections\/(0|[1-9]\d*)$/.exec(item.evidencePath);
          if (!match || state.world.connections[Number(match[1])]?.id !== item.id) continue;
          addEvidence(Object.fromEntries(Object.entries(item).filter(([key]) => key !== "evidencePath")), item.evidencePath);
        }
      } else if (args.section === "settings" && Array.isArray(envelope.items)) {
        for (const value of envelope.items) {
          const item = record(value);
          if (!item || typeof item.field !== "string" || !["geography", "socialStructure", "attributeDefinitions"].includes(item.field)) continue;
          const path = `/world/${item.field}`;
          if (item.evidencePath === path && Object.hasOwn(item, "data")) addEvidence(item.data, path);
        }
      } else if (Object.hasOwn(envelope, "data")) {
        const root = args.section === "rules" ? "/world/ruleset" : args.section === "lore" ? "/world/lore" : args.section === "story" ? "/world/story" : args.section === "settings" ? "/world" : undefined;
        const path = root === undefined ? undefined : root + (typeof args.path === "string" ? args.path : "");
        if (path !== undefined && envelope.evidencePath === path) addEvidence(envelope.data, path);
      }
    }
    return result;
  } };
  try {
    const result = await runAgent({ adapter: createAdapter(config), config: { ...config, temperature: 0.1 }, task: "world-validation",
      scope: { worldId: state.worldId, timelineId: state.timelineId, turnId: action.turnId }, budget, signal: input.signal,
      messages: [await runtimePrefix(state, "world-validation"), { role: "system", content: WORLD_VALIDATION_SKILLS.map(s => `${s.name}：${s.instructions}`).join("\n") }, { role: "user", content: JSON.stringify({
        currentTurnOnly: true, authorityStage: "引擎预演后的隔离草稿，尚未提交。已通过的后果可作为本轮呈现依据，待确认与被拒绝的后果不可以。不要再次执行 proposedEvents。", action: { type: action.type, actorId: action.actorId, targetIds: action.targetIds, parameters: action.parameters },
        authority: supplied, generatedTurn: response, proposalOrigins: input.proposalOrigins,
      }) }], tools, validateFinal: content => parseFindings(content, authority, response.proposedEvents.length), promptVersion: WORLD_VALIDATION_PROMPT_VERSION,
    });
    const findings = parseFindings(result.content, authority, response.proposedEvents.length).map(finding => {
      const path = finding.evidence.split(" = ")[0];
      return finding.severity === "hard" && !evidencePaths.has(path) ? { ...finding, severity: "uncertain" as const, evidence: "" } : finding;
    });
    const log = result.logs.at(-1);
    if (log?.diagnostics) {
      log.diagnostics.localParse = `校验 JSON 通过；硬冲突 ${findings.filter(f => f.severity === "hard").length} 项。`;
      log.diagnostics.worldValidationFindings = findings;
      try { await requestLogsRepository.put(log); } catch { /* optional diagnostics */ }
    }
    return { findings };
  } catch (error) {
    const aiError = toAiError(error, resolveApiKey(config) || undefined);
    // 用户取消与预算耗尽属于「必须让上层知道」的硬停止，向上传播。
    if (aiError.type === "aborted" || aiError.type === "agent_budget") throw error;
    // C10：其余错误（网络/超时/HTTP/Schema 等）降级为「跳过本轮世界校验」，记 warning，不整轮失败。
    console.warn(`[worldloom] 世界校验跳过（降级为空结论）：${aiError.message}`);
    return { findings: [], error: aiError.message };
  }
}
