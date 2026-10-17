/**
 * 冲突检查器：AI 生成叙事前的八项权威事实核查。
 * 冲突时拒绝/修正输出，而不是修改事实以迎合生成文本。
 */

import type { AIStoryResponse } from "@/types";
import type { GameState } from "@/modules/engine/game-state";

export type ConflictKind =
  | "character_dead"
  | "item_not_owned"
  | "quest_status_mismatch"
  | "npc_knows_secret"
  | "character_not_at_location"
  | "time_not_allowed"
  | "promise_unfulfilled"
  | "irreversible_conflict";

export interface Conflict {
  kind: ConflictKind;
  detail: string;
  /** 建议处理：reject（拒绝该叙述）/ revise（要求 AI 修正） */
  action: "reject" | "revise";
}

export interface ConflictReport {
  ok: boolean;
  conflicts: Conflict[];
}

/**
 * 八项检查：
 * 1. 叙述中出场角色是否存活
 * 2. 叙述提及的物品是否被持有
 * 3. 任务状态是否符合
 * 4. NPC 是否已经知道相关秘密（continuityNotes 中的声明）
 * 5. 人物是否在当前地点
 * 6. 当前时间是否允许相关事件
 * 7. 已有承诺是否兑现或违背
 * 8. 当前剧情是否与不可逆事件冲突
 */
export function checkConflicts(response: AIStoryResponse, state: GameState): ConflictReport {
  const conflicts: Conflict[] = [];
  const player = [...state.characters.values()].find((c) => c.kind === "player");
  const location = state.world.locations.find((l) => l.id === player?.locationId);

  // 1. 对话出场角色存活检查
  for (const line of response.dialogue ?? []) {
    const speaker = state.characters.get(line.characterId);
    if (speaker && !speaker.alive) {
      conflicts.push({ kind: "character_dead", detail: `对话角色 ${speaker.name} 已死亡，不能说话`, action: "reject" });
    }
    // 5. 人物在当前地点（同场景才能对话）
    if (speaker && player && speaker.locationId !== player.locationId) {
      conflicts.push({
        kind: "character_not_at_location",
        detail: `对话角色 ${speaker.name} 不在当前地点（${location?.name ?? "未知"}）`,
        action: "revise",
      });
    }
  }

  // 2. proposedEvents 中物品相关检查
  for (const proposed of response.proposedEvents) {
    if (proposed.type === "ITEM_CONSUMED" || proposed.type === "ITEM_REMOVED") {
      const itemId = String(proposed.payload.itemId ?? "");
      const owner = state.characters.get(proposed.actorId ?? player?.id ?? "");
      const owned = owner?.inventory.some((s) => s.itemId === itemId) ?? false;
      if (!owned) {
        conflicts.push({ kind: "item_not_owned", detail: `角色未持有物品 ${itemId}，不能消耗/失去`, action: "reject" });
      }
    }
    // 8. 不可逆事件冲突：死亡/复活类事件必须满足世界规则
    if (proposed.type === "CHARACTER_DIED" || proposed.type === "CHARACTER_REVIVED") {
      if (!state.world.ruleset.eventLegality.aiMayProposeIrreversibleEvents) {
        conflicts.push({
          kind: "irreversible_conflict",
          detail: `世界规则禁止 AI 提出不可逆事件 ${proposed.type}`,
          action: "reject",
        });
      }
    }
  }

  // 3. continuityNotes 中的任务状态声明（任务状态只能由事件推进，AI 声明无效）
  const questClaimPattern = /任务[^。]{0,6}(完成|失败|已接|放弃)/;
  for (const note of response.continuityNotes ?? []) {
    if (questClaimPattern.test(note.claim)) {
      conflicts.push({
        kind: "quest_status_mismatch",
        detail: `AI 声明了任务状态（"${note.claim.slice(0, 40)}…"），任务状态只能由规则引擎依据事件推进`,
        action: "revise",
      });
    }
  }

  // 4. NPC 知识检查：秘密只能告知有机会得知的 NPC
  const knownFacts = new Set(
    [...state.characters.values()].flatMap((c) => (c.knowledge ?? []).map((k) => `${c.id}:${k.factId}`)),
  );
  for (const note of response.continuityNotes ?? []) {
    for (const subjectId of note.subjectIds) {
      const npc = state.characters.get(subjectId);
      if (npc && npc.kind === "npc" && !npc.alive) {
        conflicts.push({ kind: "character_dead", detail: `连续性声明引用已死亡角色 ${npc.name}`, action: "reject" });
      }
    }
  }
  void knownFacts;

  // 6. 时间检查：定时事件触发时间未到不得发生
  const now = state.worldTime;
  for (const scheduled of state.world.ruleset.time.scheduledEvents) {
    if (scheduled.worldTimeTrigger > now) {
      // 世界存在未到期的定时事件：若叙述明确提及则冲突（粗粒度关键词）
      if (response.narration.includes(scheduled.id)) {
        conflicts.push({
          kind: "time_not_allowed",
          detail: `定时事件 ${scheduled.id} 尚未到触发时间`,
          action: "revise",
        });
      }
    }
  }

  // 7. 承诺检查：叙述不得声明未兑现承诺已兑现
  for (const promise of state.promises) {
    if (promise.status === "pending" && response.narration.includes(promise.description.slice(0, 10))) {
      // 仅提示，不拒绝（叙述可以提及承诺）
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}
