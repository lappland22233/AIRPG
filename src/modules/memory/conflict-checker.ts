/**
 * 冲突检查器：AI 生成叙事前的八项权威事实核查。
 * 冲突时拒绝/修正输出，而不是修改事实以迎合生成文本。
 */

import type { AIStoryResponse } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { findPlayer } from "@/modules/engine/state-utils";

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
  const player = findPlayer(state);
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
      // 只在「确实能判断」时报冲突：payload 没给 itemId、行动角色未知、物品定义不存在时
      // 交由事件级复核处理（那里的错误信息更准确），避免在这里误判并整条回退 AI 叙事
      const itemExists = state.world.items.some((i) => i.id === itemId);
      if (itemId && owner && itemExists) {
        const owned = (owner.inventory ?? []).some((s) => s.itemId === itemId);
        if (!owned) {
          conflicts.push({ kind: "item_not_owned", detail: `角色未持有物品 ${itemId}，不能消耗/失去`, action: "reject" });
        }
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

  // 4. NPC 知识检查（P2-8 实化）：秘密只能告知「有机会得知」的 NPC ——
  //    ① 知识持有者必须存在且存活；② sourceEventId 不得为空（伪造来源 = 凭空注入知识）；
  //    ③ 重复注入同一事实不算冲突（归约是幂等的）。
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
  for (const proposed of response.proposedEvents) {
    if (proposed.type !== "NPC_LEARNED_FACT") continue;
    const holderId = String(proposed.payload.npcId ?? proposed.actorId ?? "");
    const factId = String(proposed.payload.factId ?? "");
    const holder = state.characters.get(holderId);
    const sourceEventId = String(proposed.payload.sourceEventId ?? "");
    if (!holder) {
      conflicts.push({ kind: "npc_knows_secret", detail: `知识注入的目标角色不存在：${holderId}`, action: "reject" });
      continue;
    }
    if (!holder.alive) {
      conflicts.push({ kind: "character_dead", detail: `已死亡角色 ${holder.name} 不可能获得新知识`, action: "reject" });
      continue;
    }
    if (!sourceEventId) {
      // 事件本身会被类型守卫与落地期来源校验剔除（状态安全），因此这里只提示、不整条丢弃叙事：
      // 模型很少主动产出 sourceEventId，用 reject 会让「凡涉及秘密的回合」全部退回本地文本
      conflicts.push({
        kind: "npc_knows_secret",
        detail: `知识事实 ${factId} 缺少来源事件（sourceEventId），该注入不会被落地`,
        action: "revise",
      });
      continue;
    }
    if (knownFacts.has(`${holderId}:${factId}`)) {
      // 已知：无需冲突（归约幂等，重复注入不改变状态）
    }
  }

  // 6. 时间检查（P2-8 实化）：未到期的定时事件不得被 AI 提前触发。
  //    判定必须**指向该定时事件本身**（payload 中出现它的 id）：只比对事件类型会把
  //    「任何同类型事件」都当成提前触发（例如 WORLD_TIME_ADVANCED 休息推进时间），
  //    进而把整条 AI 叙事退回本地文本。
  const now = state.worldTime;
  for (const scheduled of state.world.ruleset.time.scheduledEvents) {
    if (scheduled.worldTimeTrigger <= now) continue; // 已到期：允许
    const sameType = response.proposedEvents.filter((p) => p.type === scheduled.eventType);
    if (sameType.length === 0) continue;
    const referencesScheduled = sameType.some((p) =>
      Object.values(p.payload ?? {}).some((value) => typeof value === "string" && value.includes(scheduled.id)),
    );
    conflicts.push(
      referencesScheduled
        ? {
            kind: "time_not_allowed",
            detail: `定时事件 ${scheduled.id}（${scheduled.eventType}）在世界时间 ${scheduled.worldTimeTrigger} 才到期，当前 ${now}`,
            action: "reject",
          }
        : {
            kind: "time_not_allowed",
            detail: `本轮存在与未到期定时事件同类型（${scheduled.eventType}）的提议，请确认不是提前触发 ${scheduled.id}`,
            action: "revise",
          },
    );
  }

  // 7. 承诺检查（P2-8 实化）：不得声明未兑现承诺已兑现；单纯提及不算冲突
  const completedClaim = /(已完成|已兑现|已经完成|已经兑现|履行了|兑现了)/;
  for (const promise of state.promises) {
    if (promise.status !== "pending") continue;
    const keyword = promise.description.slice(0, 10);
    if (!keyword || !response.narration.includes(keyword)) continue; // 未提及：无冲突
    const nearby = response.narration.split(keyword).some((_, index) => {
      const window = response.narration.slice(Math.max(0, index - 20), index + keyword.length + 20);
      return completedClaim.test(window);
    });
    if (nearby) {
      conflicts.push({
        kind: "promise_unfulfilled",
        detail: `承诺「${promise.description.slice(0, 30)}」仍待履行，叙述却声称已完成`,
        action: "revise",
      });
    }
  }

  return { ok: conflicts.length === 0, conflicts };
}
