import { uuid } from "@/utils/uuid";
import type { CommitResult, ProposedEvent } from "@/types";
import type { GameRuntime } from "@/modules/engine/turn-pipeline";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { buildAcquireEvents, buildRemoveEvents, countInInventory } from "@/modules/engine/inventory-engine";
import { questDefinitionOf, rewardEvents } from "@/modules/engine/quest-engine";
import { TRUST_PER_QUEST } from "@/modules/relations/favorability";

export type GodOperation =
  | { kind: "add_location"; name: string; description: string; fromLocationId?: string }
  | { kind: "add_npc"; name: string; description: string; locationId?: string }
  | { kind: "add_item"; name: string; description: string }
  | { kind: "move_character"; characterId: string; locationId: string }
  | { kind: "set_health"; characterId: string; value: number }
  | { kind: "set_currency"; characterId: string; currencyId: string; value: number }
  | { kind: "set_inventory"; characterId: string; itemId: string; quantity: number }
  | { kind: "set_quest_objective"; questId: string; objectiveId: string; value: number }
  | { kind: "finish_quest"; questId: string; outcome: "completed" | "failed" | "abandoned" }
  | { kind: "set_relationship"; subjectId: string; targetId: string; dimension: "trust" | "hostility" | "respect" | "affection" | "favorability"; value: number };

/** Write explicit player-authored facts using registered events and the normal transactional event log. */
export async function applyGodOperation(runtime: GameRuntime, operation: GodOperation): Promise<{ result: CommitResult; entityId?: string }> {
  const state = runtime.getState();
  if (!state.world.godMode?.enabled) throw new Error("请先开启 God 模式");
  const player = runtime.getPlayer();
  if (!player) throw new Error("当前游戏没有玩家角色");
  const reason = "玩家通过 God 模式设定";
  let entityId: string | undefined;
  let events: ProposedEvent[];
  // Explicit director actions are validated below against authoritative state;
  // unlike AI proposals they need not obey travel or per-event AI limits.
  let verifyAsAiProposal = true;
  switch (operation.kind) {
    case "add_location":
      entityId = `loc-${uuid()}`;
      events = [{ type: "LOCATION_ADDED", payload: { newLocationId: entityId, name: operation.name.trim(), description: operation.description.trim(), type: "special", dangerLevel: 0, fromLocationId: operation.fromLocationId ?? player.locationId, travelMinutes: 1, bidirectional: true, reason }, reason, importance: "A" }];
      break;
    case "add_npc":
      entityId = `npc-${uuid()}`;
      events = [{ type: "NPC_ADDED", payload: { newNpcId: entityId, name: operation.name.trim(), description: operation.description.trim(), locationId: operation.locationId ?? player.locationId, reason }, reason, importance: "A" }];
      break;
    case "add_item":
      entityId = `item-${uuid()}`;
      events = [{ type: "ITEM_ADDED", payload: { itemId: entityId, name: operation.name.trim(), description: operation.description.trim(), reason }, reason, importance: "A" }];
      break;
    case "move_character": {
      const character = state.characters.get(operation.characterId);
      if (!character || !character.alive) throw new Error("请选择存活的角色");
      if (!state.world.locations.some(location => location.id === operation.locationId)) throw new Error("目的地不存在");
      if (character.locationId === operation.locationId) throw new Error("角色已在该地点");
      const payload = { fromLocationId: character.locationId, toLocationId: operation.locationId };
      if (character.kind === "player") {
        const scene = state.world.locations.find(location => location.id === character.locationId)?.privateScene;
        // As with normal movement, companions left outside a private scene do not
        // teleport with the player; an invited non-party NPC returns to its origin.
        const followPartyIds = scene ? state.party.filter(id => {
          const member = state.characters.get(id);
          return member?.alive && member.locationId === character.locationId;
        }) : undefined;
        const invited = scene && operation.locationId === scene.originId
          ? scene.participantIds.map(id => state.characters.get(id)).filter(npc => npc?.kind === "npc" && npc.alive && npc.locationId === character.locationId && !state.party.includes(npc.id))
          : [];
        events = invited.map(npc => ({ type: "NPC_MOVED", actorId: character.id, targetIds: [npc!.id], payload: { ...payload, characterId: npc!.id, reason }, reason, importance: "A" }));
        events.push({ type: "PLAYER_MOVED", actorId: character.id, payload: { ...payload, travelMinutes: 0, ...(followPartyIds ? { followPartyIds } : {}) }, reason, importance: "A" });
      } else {
        events = [{ type: "NPC_MOVED", actorId: character.id, payload: { ...payload, characterId: character.id, reason }, reason, importance: "A" }];
      }
      verifyAsAiProposal = false;
      break;
    }
    case "set_health": {
      const character = state.characters.get(operation.characterId);
      if (!character) throw new Error("角色不存在");
      if (!Number.isSafeInteger(operation.value) || operation.value < 0 || operation.value > character.maxHp) throw new Error("生命值必须是 0 到生命上限之间的整数");
      const value = operation.value;
      events = [];
      if (value === 0 && character.alive) {
        events.push({ type: "CHARACTER_DIED", actorId: player.id, targetIds: [character.id], payload: { characterId: character.id, cause: reason }, reason, importance: "S" });
      } else if (value > 0) {
        if (!character.alive) events.push({ type: "CHARACTER_REVIVED", actorId: player.id, targetIds: [character.id], payload: { characterId: character.id }, reason, importance: "S" });
        const from = character.alive ? character.hp : character.maxHp;
        if (value > from) events.push({ type: "CHARACTER_HEALED", actorId: player.id, targetIds: [character.id], payload: { targetId: character.id, amount: value - from }, reason, importance: "A" });
        else if (value < from) events.push({ type: "DAMAGE_APPLIED", actorId: player.id, targetIds: [character.id], payload: { targetId: character.id, amount: from - value, damageType: reason }, reason, importance: "A" });
      }
      if (!events.length) throw new Error("生命值已经是所选数值");
      verifyAsAiProposal = false;
      break;
    }
    case "set_currency": {
      const character = state.characters.get(operation.characterId);
      if (!character) throw new Error("角色不存在");
      if (!state.world.currencies.some(currency => currency.id === operation.currencyId)) throw new Error("货币不存在");
      if (!Number.isSafeInteger(operation.value) || operation.value < 0) throw new Error("货币数量必须是非负整数");
      const before = character.currencies[operation.currencyId] ?? 0;
      const delta = operation.value - before;
      if (!Number.isSafeInteger(delta)) throw new Error("货币变化数值超出安全范围");
      if (!delta) throw new Error("货币数量已经是所选数值");
      events = [{ type: "GOLD_CHANGED", actorId: character.id, payload: { currencyId: operation.currencyId, delta, balanceAfter: operation.value, reason }, reason, importance: "A" }];
      verifyAsAiProposal = false;
      break;
    }
    case "set_inventory": {
      const character = state.characters.get(operation.characterId);
      if (!character) throw new Error("角色不存在");
      if (!state.world.items.some(item => item.id === operation.itemId)) throw new Error("物品不存在");
      if (!Number.isSafeInteger(operation.quantity) || operation.quantity < 0 || operation.quantity > 10000) throw new Error("背包数量必须是 0 到 10000 的整数");
      const delta = operation.quantity - countInInventory(character, operation.itemId);
      if (!delta) throw new Error("背包数量已经是所选数值");
      events = delta > 0
        ? buildAcquireEvents(state, character.id, operation.itemId, delta, reason)
        : buildRemoveEvents(state, character.id, operation.itemId, -delta, reason);
      verifyAsAiProposal = false;
      break;
    }
    case "set_quest_objective": {
      const quest = state.quests.get(operation.questId);
      if (!quest || quest.status !== "active") throw new Error("请选择进行中的任务");
      const objective = quest.objectives.find(item => item.objectiveId === operation.objectiveId);
      if (!objective) throw new Error("任务目标不存在");
      if (!Number.isSafeInteger(operation.value) || operation.value < 0 || operation.value > objective.required) throw new Error(`目标进度必须是 0 到 ${objective.required} 的整数`);
      if (objective.current === operation.value) throw new Error("目标进度已经是所选数值");
      // Incomplete state-based goals are recalculated after every commit. Do not
      // report success for a value the engine would immediately overwrite.
      if (operation.value < objective.required && objective.targetId) {
        if (objective.type === "collect") {
          const actual = Math.min(countInInventory(player, objective.targetId), objective.required);
          if (operation.value !== actual) throw new Error("收集目标的未完成进度由玩家背包决定，请先调整玩家持有的对应物品数量，或直接完成目标");
        } else if (objective.type === "reach") {
          const actual = player.locationId === objective.targetId ? objective.required : 0;
          if (operation.value !== actual) throw new Error("到达目标的未完成进度由玩家所在地点决定，请先调整玩家位置，或直接完成目标");
        }
      }
      events = [{ type: "QUEST_OBJECTIVE_PROGRESS", actorId: player.id, payload: { questId: quest.id, objectiveId: objective.objectiveId, current: operation.value, required: objective.required }, reason, importance: "A" }];
      verifyAsAiProposal = false;
      break;
    }
    case "finish_quest": {
      const quest = state.quests.get(operation.questId);
      if (!quest || quest.status !== "active") throw new Error("请选择进行中的任务");
      if (!["completed", "failed", "abandoned"].includes(operation.outcome)) throw new Error("任务结果无效");
      const definition = questDefinitionOf(state, quest);
      if (!definition) throw new Error("任务定义不存在");
      events = [];
      if (operation.outcome === "completed") {
        for (const objective of quest.objectives) {
          if (!objective.completed) events.push({ type: "QUEST_OBJECTIVE_PROGRESS", actorId: player.id, payload: { questId: quest.id, objectiveId: objective.objectiveId, current: objective.required, required: objective.required }, reason, importance: "A" });
        }
        const lastStage = Math.max(0, definition.stages.length - 1);
        if (quest.stage < lastStage) events.push({ type: "QUEST_STAGE_CHANGED", actorId: player.id, payload: { questId: quest.id, fromStage: quest.stage, toStage: lastStage }, reason, importance: "A" });
        events.push({ type: "QUEST_COMPLETED", actorId: player.id, payload: { questId: quest.id }, reason, importance: "S" });
        events.push(...rewardEvents(definition, state, player.id));
        const giverId = definition.rewardGiverNpcId ?? definition.relatedCharacters[0];
        if (giverId && giverId !== player.id && state.characters.has(giverId)) events.push({ type: "RELATION_CHANGED", actorId: player.id, payload: { subjectId: giverId, targetId: player.id, dimension: "trust", delta: TRUST_PER_QUEST }, reason: "完成任务，赢得信任", importance: "A" });
      } else {
        events.push({ type: operation.outcome === "failed" ? "QUEST_FAILED" : "QUEST_ABANDONED", actorId: player.id, payload: { questId: quest.id, ...(operation.outcome === "failed" ? { reason } : {}) }, reason, importance: "S" });
      }
      verifyAsAiProposal = false;
      break;
    }
    case "set_relationship": {
      if (!["trust", "hostility", "respect", "affection", "favorability"].includes(operation.dimension)) throw new Error("关系维度无效");
      const subject = state.characters.get(operation.subjectId);
      if (!subject || !state.characters.has(operation.targetId)) throw new Error("请选择存在的角色");
      if (operation.subjectId === operation.targetId) throw new Error("关系的双方不能是同一角色");
      if (!Number.isInteger(operation.value) || operation.value < -100 || operation.value > 100) throw new Error("关系值必须是 -100 至 100 的整数");
      const relation = subject.relationships[operation.targetId];
      const before = operation.dimension === "favorability" ? relation?.favorability ?? 0 : relation?.dimensions[operation.dimension] ?? 0;
      let remaining = operation.value - before;
      if (!remaining) throw new Error("关系已经是所选数值");
      events = [];
      // Each event respects the standard per-event bound; the whole change commits atomically.
      while (remaining !== 0) {
        const delta = Math.sign(remaining) * Math.min(20, Math.abs(remaining));
        const payload = { subjectId: operation.subjectId, targetId: operation.targetId, delta };
        events.push({ type: operation.dimension === "favorability" ? "FAVORABILITY_CHANGED" : "RELATION_CHANGED", payload: operation.dimension === "favorability" ? payload : { ...payload, dimension: operation.dimension }, reason, importance: "A" });
        remaining -= delta;
      }
      break;
    }
  }
  // Verified copies: clamped payloads live in patchedEvent (the input events are never mutated).
  const verifiedEvents = verifyAsAiProposal
    ? events.map((event) => {
        const checked = verifyProposalEvent(event, state);
        if (!checked.ok) throw new Error(checked.reason);
        return checked.patchedEvent ?? event;
      })
    : events;
  const id = uuid();
  const result = await runtime.submitProposals({ actionId: `god-director-${id}`, turnId: `god-${id}`, events: verifiedEvents, expectedSeq: state.lastEventSeq, director: true });
  return { result, entityId };
}
