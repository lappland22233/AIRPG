import { runAgent, AgentBudget } from "./agent-runtime";
import { createWorldTools, compactScene } from "./agent-tools";
import { runtimePrefix, AGENT_PROMPT_VERSION } from "./agent-prompts";
/**
 * 世界级 NPC 自主决策。该通道只提出事件，不直接写状态；所有自动事件经过完整事件复核，
 * 重要事件进入与普通 AI 提议相同的待确认队列。
 */

import type { AiConfig, AIStoryResponse, GameEvent, TurnId } from "@/types";
import { AiServiceError } from "@/types/ai";
import type { GameState } from "@/modules/engine/game-state";
import { findPlayer } from "@/modules/engine/state-utils";
import { createAdapter } from "./providers/adapter-registry";
import { parseNpcAgencyResponse, validateProposals, type ValidatedProposal } from "./output-validator";

/** Events directly witnessed in this location, without unrelated private state. */
function witnessedPlayerEvent(event: GameEvent, state: GameState, playerId: string, locationId: string): GameEvent | undefined {
  if (event.actorId !== playerId) return undefined;
  let payload: Record<string, unknown> | undefined;
  if (event.type === "PLAYER_MOVED" && event.payload.toLocationId === locationId) {
    // Arrival is visible; the origin and travel history are not automatically known.
    payload = { toLocationId: locationId };
  } else if (event.type === "CHARACTER_TALKED" && state.characters.get(String(event.payload.characterId))?.locationId === locationId) {
    payload = { characterId: event.payload.characterId, topic: event.payload.topic, message: event.payload.message };
  } else if (event.type === "DAMAGE_APPLIED" && state.characters.get(String(event.payload.targetId))?.locationId === locationId) {
    payload = { targetId: event.payload.targetId, amount: event.payload.amount, damageType: event.payload.damageType };
  }
  if (!payload) return undefined;
  return { ...event, payload };
}

export const NPC_AGENCY_PROMPT_VERSION = "npc-agency-v1";
export const MAX_NPC_AGENCY_EVENTS_PER_TURN = 3;

/** 可在无确认时结算的微小社会行为。 */
const AUTO_EVENT_TYPES = new Set([
  "CHARACTER_TALKED",
  "NPC_MOVED",
  "NPC_LEARNED_FACT",
  "RELATION_CHANGED",
  "FAVORABILITY_CHANGED",
]);

/** 仅在现有事件权限允许提议时出现；最终仍需玩家确认并再次通过完整校验。 */
const CONFIRM_EVENT_TYPES = new Set([
  "QUEST_OBJECTIVE_PROGRESS",
  "QUEST_STAGE_CHANGED",
  "QUEST_ACCEPTED",
  "QUEST_COMPLETED",
  "QUEST_FAILED",
  "QUEST_ABANDONED",
  "COMPANION_RECRUITED",
  "COMPANION_DISMISSED",
  "COMPANION_SUMMONED",
  "GOLD_CHANGED",
  "ITEM_ACQUIRED",
  "ITEM_CONSUMED",
  "ITEM_EQUIPPED",
  "ITEM_UNEQUIPPED",
  "ITEM_REMOVED",
  "FACTION_REPUTATION_CHANGED",
  "LOCATION_ADDED",
  "NPC_ADDED",
  "ITEM_ADDED",
]);

export function gateNpcAgencyProposals(
  validated: ValidatedProposal,
  state: GameState,
  maxEvents = 3,
): ValidatedProposal {
  const player = findPlayer(state);
  const eligibleActors = new Set(
    [...state.characters.values()]
      .filter((character) => character.kind === "npc" && character.alive && character.locationId === player?.locationId)
      .map((character) => character.id),
  );
  const decisions: ValidatedProposal["decisions"] = [];
  const rejected = [...validated.rejected];
  const promotedConfirmIndexes = new Set<number>();
  let acceptedCount = 0;

  for (const item of validated.decisions) {
    if (acceptedCount >= Math.max(0, Math.min(3, maxEvents))) {
      rejected.push({ event: item.event, reason: "超过本回合 NPC 自主行动上限", index: item.index });
      continue;
    }
    if (!item.event.actorId || !eligibleActors.has(item.event.actorId)) {
      rejected.push({ event: item.event, reason: "自主行动只能由当前地点存活的 NPC 发起", index: item.index });
      continue;
    }
    if (AUTO_EVENT_TYPES.has(item.event.type) && item.decision.allowed) {
      decisions.push(item);
      acceptedCount += 1;
      continue;
    }
    // The shared proposal validator represents valid confirm-tier events as
    // allowed:false. Preserve that confirmation state instead of rejecting it.
    const mayRequireConfirmation = item.decision.tier === "confirm" ||
      (item.decision.tier !== "restricted" && item.decision.allowed);
    if (CONFIRM_EVENT_TYPES.has(item.event.type) && mayRequireConfirmation) {
      if (item.index !== undefined) promotedConfirmIndexes.add(item.index);
      decisions.push({
        ...item,
        decision: {
          tier: "confirm",
          allowed: false,
          reason: "NPC 自主行动涉及重要状态变化，需要玩家确认",
          confirmPrompt: `NPC 自主提议：${item.event.type}（${item.event.reason}）`,
        },
      });
      acceptedCount += 1;
      continue;
    }
    rejected.push({ event: item.event, reason: `NPC 自主行动不允许提议 ${item.event.type}，或世界规则禁止该事件`, index: item.index });
  }

  const autoEvents = decisions.filter((item) => item.decision.allowed).map((item) => item.event);
  return {
    ...validated,
    proposedEvents: autoEvents,
    decisions,
    rejected: rejected.filter((item) => item.index === undefined || !promotedConfirmIndexes.has(item.index)),
  };
}

export async function decideNpcActions(options: {
  state: GameState; config: AiConfig; turnId: TurnId; events: GameEvent[]; signal?: AbortSignal; budget?: AgentBudget; feedback?: string;
}): Promise<ValidatedProposal | null> {
  const { state, config, turnId, events, signal } = options;
  const agency = state.world.narrativeConfig.npcAgency;
  const player = findPlayer(state);
  if (!agency?.enabled || !player || state.world.narrativeConfig.npcProactivity <= 0) return null;
  const npcs = [...state.characters.values()].filter(c => c.kind === "npc" && c.alive && c.locationId === player.locationId)
    .slice(0, Math.max(1, Math.min(3, agency.maxNpcActorsPerTurn || 1)));
  if (!npcs.length) return null;
  const budget = options.budget ?? new AgentBudget(config.agentConfig, config.maxOutputTokens);
  const proposedEvents: AIStoryResponse["proposedEvents"] = [];
  const scene = compactScene(state);
  for (const npc of npcs) {
    // Agency is optional and must leave requests for dialogue and settlement.
    if (budget.requests >= budget.limits.maxRequests - Math.min(3, budget.limits.maxRequests)) break;
    const visibleEvents = events.flatMap(event => {
      if (event.actorId === npc.id || event.targetIds.includes(npc.id) || npc.knowledge.some(fact => fact.sourceEventId === event.id)) return [event];
      const witnessed = witnessedPlayerEvent(event, state, player.id, npc.locationId);
      return witnessed ? [witnessed] : [];
    });
    let result: Awaited<ReturnType<typeof runAgent>>;
    try { result = await runAgent({ adapter: createAdapter(config), config, task: "npcAgency",
      scope: { worldId: state.worldId, timelineId: state.timelineId, turnId }, budget, signal, agentKey: npc.id,
      messages: [await runtimePrefix(state, "npcAgency"), { role: "user", content: JSON.stringify({
        scene: { worldTime: scene.worldTime, player: scene.player && { id: scene.player.id, name: scene.player.name, locationId: scene.player.locationId }, presentCharacters: scene.presentCharacters },
        repairFeedback: options.feedback ? "此前提议与权威事实有冲突，请仅依据当前角色可见证据重新决策。" : undefined,
        playerActionEvents: visibleEvents.slice(-20), proactivity: state.world.narrativeConfig.npcProactivity,
        npcs: [{ id: npc.id, name: npc.name, personality: npc.personality, description: npc.description,
          knownFacts: npc.knowledge, relationshipToPlayer: npc.relationships[player.id] }],
      }) }], tools: createWorldTools({ state, role: "npcAgency", config, budget, signal, turnId, characterIds: [npc.id] }),
      validateFinal: content => {
        const parsed = parseNpcAgencyResponse(content);
        if (parsed.proposedEvents.some(event => event.actorId !== npc.id)) throw new AiServiceError("schema_violation", "自主行动只能由当前角色发起");
        return parsed;
      }, promptVersion: `${AGENT_PROMPT_VERSION}/npcAgency`,
    }); } catch (error) {
      const type = error instanceof AiServiceError ? error.type : undefined;
      // 用户取消：向上传播，整轮停止。
      if (type === "aborted") throw error;
      // 预算耗尽：停止排期后续 NPC，已收集的提议照常返回（不整轮失败）。
      if (type === "agent_budget") { budget.check(signal); break; }
      // C10：其余错误（网络/超时/HTTP/Schema 等）降级为跳过该 NPC 决策，记 warning，继续下一个 NPC，不整轮失败。
      console.warn(`[worldloom] NPC 自主决策跳过（${npc.id}）：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    proposedEvents.push(...parseNpcAgencyResponse(result.content).proposedEvents);
    if (proposedEvents.length >= MAX_NPC_AGENCY_EVENTS_PER_TURN) break;
  }
  return gateNpcAgencyProposals(validateProposals({ narration: "", proposedEvents: proposedEvents.slice(0, MAX_NPC_AGENCY_EVENTS_PER_TURN) }, state), state);
}
