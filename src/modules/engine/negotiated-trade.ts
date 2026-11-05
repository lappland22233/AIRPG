import { uuid } from "@/db/uuid";
import type { TradeDeal } from "@/types/trade";
import type { GameEvent, ProposedEvent } from "@/types";
import { applyEvent, cloneGameState, type GameState } from "./game-state";
import { buildTradeEvents } from "./inventory-engine";
import { verifyProposalEvent } from "./proposal-verifier";

type Deal = Pick<TradeDeal, "terms" | "promise" | "itemDraft" | "characterDraft">;

/** Validate every part against a private draft before returning one atomic batch. */
export function buildNegotiatedTradeEvents(state: GameState, actorId: string, npcId: string, deal: Deal): ProposedEvent[] {
  const actor = state.characters.get(actorId);
  const npc = state.characters.get(npcId);
  if (!actor || actor.kind !== "player" || !npc || npc.kind !== "npc" || !npc.alive || npc.locationId !== actor.locationId) {
    throw new Error("交易对象必须是在场且存活的 NPC");
  }
  const shadow = cloneGameState(state);
  const events: ProposedEvent[] = [];
  const append = (event: ProposedEvent, verify = false) => {
    // Clamped payloads live in the returned copy; the input event is never mutated.
    let finalEvent = event;
    if (verify) {
      const result = verifyProposalEvent(event, shadow);
      if (!result.ok) throw new Error(result.reason);
      finalEvent = result.patchedEvent ?? event;
    }
    events.push(finalEvent);
    applyEvent(shadow, { ...finalEvent, targetIds: finalEvent.targetIds ?? [], id: "trade-preview", timelineId: state.timelineId,
      turnId: "trade-preview", seq: 0, occurredAt: state.worldTime, sourceActionId: "trade-preview", rulesetVersion: state.rulesetVersion } as GameEvent);
  };
  const terms = deal.terms;
  const goods = !!(terms.giveGold || terms.receiveGold || terms.giveItems?.length || terms.receiveItems?.length);
  if (!goods && !terms.giveCharacters?.length && !terms.receiveCharacters?.length && !deal.promise) throw new Error("条款为空");
  if (deal.promise && (terms.receiveGold || terms.receiveItems?.length)) throw new Error("承诺的报酬必须在完成后交付");
  if (deal.characterDraft) {
    if (!terms.receiveCharacters?.includes(deal.characterDraft.newNpcId)) throw new Error("未使用的交易角色定义");
    append({ type: "NPC_ADDED", actorId, payload: { ...deal.characterDraft, locationId: actor.locationId, reason: "交易中换来的人" }, reason: "交易角色定义", importance: "A" }, true);
  }
  if (deal.itemDraft) {
    if (![...(terms.receiveItems ?? []), ...(deal.promise?.rewardItems ?? [])].some((i) => i.itemId === deal.itemDraft!.itemId)) throw new Error("未使用的交易物品定义");
    append({ type: "ITEM_ADDED", actorId, payload: { ...deal.itemDraft, reason: "交易中现场定义的物品" }, reason: "交易物品定义", importance: "A" }, true);
  }
  // Repeated item entries must be validated cumulatively, not independently.
  for (const side of [terms.giveItems ?? [], terms.receiveItems ?? []]) {
    if (new Set(side.map((i) => i.itemId)).size !== side.length) throw new Error("交易物品重复");
  }
  if (goods) for (const event of buildTradeEvents(shadow, actorId, terms, npcId, { useQuotedPrices: true })) append(event);
  const ids = [...(terms.giveCharacters ?? []), ...(terms.receiveCharacters ?? [])];
  if (new Set(ids).size !== ids.length || ids.includes(npcId) || ids.includes(actorId)) throw new Error("交易角色重复或无效");
  // Dismiss first so a full party can exchange a companion.
  for (const id of terms.giveCharacters ?? []) append({ type: "COMPANION_DISMISSED", actorId, targetIds: [id], payload: { characterId: id, reason: "交易中交出的同伴" }, reason: "交出同伴", importance: "A" }, true);
  for (const id of terms.receiveCharacters ?? []) append({ type: "COMPANION_RECRUITED", actorId, targetIds: [id], payload: { characterId: id, role: "交易得来", reason: "交易的一部分" }, reason: "交易换来的人", importance: "A" }, true);
  if (deal.promise) {
    const p = deal.promise;
    const t = p.trigger;
    if (!p.description.trim() || !t?.targetId) throw new Error("承诺缺少可判定的完成条件");
    const valid = t.kind === "reach" ? shadow.world.locations.some((l) => l.id === t.targetId)
      : t.kind === "collect" ? shadow.world.items.some((i) => i.id === t.targetId)
      : (t.kind === "talk" || t.kind === "kill") && shadow.characters.has(t.targetId);
    if (!valid) throw new Error("承诺条件的目标不存在");
    for (const item of p.rewardItems ?? []) if (!shadow.world.items.some((i) => i.id === item.itemId)) throw new Error(`承诺报酬物品不存在：${item.itemId}`);
    append({ type: "PROMISE_MADE", actorId, targetIds: [npcId], payload: {
      promiseId: `promise-${uuid()}`, npcId, description: p.description, triggerKind: t.kind, triggerTargetId: t.targetId,
      ...(t.required !== undefined ? { triggerRequired: t.required } : {}),
      ...(p.rewardGold !== undefined ? { rewardGold: p.rewardGold } : {}),
      ...(p.rewardItems !== undefined ? { rewardItems: p.rewardItems } : {}),
    }, reason: "答应替对方做事（报酬事成后交付）", importance: "B" });
  }
  return events;
}
