import { checksumTaggedOf, fnv1a64Hex, inferChecksumAlgorithm, stableStringify } from "@/db/checksum";
import { deepClone } from "@/db/clone";
import type { CombatState, GameEvent, GameStateHead, Snapshot, TimelineId, TimelineMeta, WorldDefinition } from "@/types";
import { verifyEventChain } from "./event-store";
import { applyEvents, createEmptyState, deserializeState, type GameState } from "./game-state";
import { backfillQuestDeadlines } from "./quest-deadline";
import { instantiateQuests } from "./quest-engine";
import { SeedableRandom } from "./random-source";
import { countPlayerTurns } from "./turn-count";

/** Verify the stored algorithm before restoring or re-signing a snapshot. */
export async function restoreSnapshotState(
  snapshot: Snapshot,
  world: WorldDefinition,
  timelineId: TimelineId,
): Promise<GameState | undefined> {
  if (snapshot.worldId !== world.id || snapshot.timelineId !== timelineId) return undefined;
  try {
    const algorithm = snapshot.checksumAlg ?? inferChecksumAlgorithm(snapshot.checksum);
    const expected = snapshot.checksum.toLowerCase();
    if (algorithm === "fnv64") {
      if (fnv1a64Hex(stableStringify(snapshot.state)) !== expected.replace(/-fnv1a$/, "")) return undefined;
    } else {
      const actual = await checksumTaggedOf(snapshot.state);
      if (actual.alg !== "sha256" || actual.value !== expected) return undefined;
    }
    if (snapshot.state.lastEventSeq !== snapshot.seq) return undefined;
    return deserializeState(snapshot.state, world, timelineId);
  } catch {
    return undefined;
  }
}

export function snapshotMatchesEvent(snapshot: Snapshot, event: GameEvent | undefined): boolean {
  return snapshot.sourceEventId === undefined || snapshot.sourceEventId === event?.id;
}

/** Replay a consistent set of records without opening a database transaction. */
export async function restoreTimelineState(input: {
  world: WorldDefinition;
  timelineId: TimelineId;
  events: GameEvent[];
  snapshots: Snapshot[];
  head?: GameStateHead;
  mode?: TimelineMeta["mode"];
}): Promise<{ state: GameState; snapshot?: Snapshot }> {
  const { world, timelineId, head } = input;
  const events = [...input.events].sort((a, b) => a.seq - b.seq);
  const maxSeq = events.at(-1)?.seq ?? 0;
  const eventsBySeq = new Map(events.map((event) => [event.seq, event]));
  const candidates = input.snapshots
    .filter((snapshot) => snapshot.seq <= maxSeq && snapshotMatchesEvent(snapshot, eventsBySeq.get(snapshot.seq)))
    .sort((a, b) => b.seq - a.seq || b.createdAt - a.createdAt);

  let state: GameState | undefined;
  let snapshot: Snapshot | undefined;
  for (const candidate of candidates) {
    state = await restoreSnapshotState(candidate, world, timelineId);
    if (state) {
      snapshot = candidate;
      break;
    }
  }
  if (!state) {
    state = createEmptyState(world, timelineId);
    if (input.mode !== "roleplay") instantiateQuests(state);
  }
  applyEvents(state, snapshot ? events.filter((event) => event.seq > snapshot.seq) : events);
  state.lastEventSeq = maxSeq;
  const completeLog = verifyEventChain(events).ok && events.length > 0 && (!head || head.lastEventSeq === maxSeq);
  state.turnCount = completeLog ? countPlayerTurns(events) : (head?.turnCount ?? countPlayerTurns(events));
  if (input.mode === "roleplay") {
    state.combatSession = undefined;
    state.combatRandomState = undefined;
    return { state, snapshot };
  }
  state = backfillQuestDeadlines(state, events, completeLog);

  let combat = state.combatSession ? deepClone(state.combatSession) : undefined;
  let random = combat && Number.isFinite(state.combatRandomState) ? state.combatRandomState : undefined;
  for (const event of events) {
    if (event.type === "COMBAT_SESSION_UPDATED") {
      const session = event.payload.session as CombatState | undefined;
      if (session && typeof session.id === "string" && Array.isArray(session.turnOrder) && Array.isArray(session.participants)) {
        combat = { ...deepClone(session), worldId: world.id, timelineId, commandSequence: session.commandSequence ?? 0 };
        const seed = Number(event.payload.randomState);
        if (!Number.isFinite(seed) || seed < 0) {
          throw new Error(`战斗检查点 randomState 非法（${String(event.payload.randomState)}）：必须为非负有限数。事件 id=${event.id}，seq=${event.seq}`);
        }
        random = new SeedableRandom(seed).snapshot();
      }
    } else if (event.type === "COMBAT_ENDED" && combat && combat.id === event.payload.combatId) {
      combat.status = event.payload.outcome as CombatState["status"];
    }
  }
  state.combatSession = combat;
  state.combatRandomState = random;
  return { state, snapshot };
}
