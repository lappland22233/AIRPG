/**
 * 本地叙事生成器（无 AI 时的确定性叙事）。
 * 由已提交事件生成可读中文叙述与对话，写入叙事历史。
 * AI 可用时由 ai-service 生成叙事；本模块保证离线可玩。
 */

import type { GameEvent, NarrativeEntry } from "@/types";
import { uuid } from "@/db/uuid";
import type { GameState } from "@/modules/engine/game-state";
import { favorabilityOf, favorabilityTier } from "@/modules/relations/favorability";

/** 关系维度中文名（RELATION_CHANGED 叙述用） */
const DIMENSION_LABELS: Record<string, string> = {
  trust: "信任",
  hostility: "敌意",
  respect: "尊重",
  affection: "好感",
};

export interface LocalNarration {
  narration: string;
  dialogue: Array<{ characterId: string; text: string; emotion?: string }>;
  sceneTitle?: string;
}

function nameOf(state: GameState, id: string | undefined): string {
  if (!id) return "某人";
  return state.characters.get(id)?.name ?? id;
}

function locationName(state: GameState, id: string | undefined): string {
  if (!id) return "某处";
  return state.world.locations.find((l) => l.id === id)?.name ?? id;
}

export function narrateLocally(events: GameEvent[], state: GameState): LocalNarration {
  const parts: string[] = [];
  const dialogue: LocalNarration["dialogue"] = [];
  let sceneTitle: string | undefined;

  for (const event of events) {
    const p = event.payload;
    switch (event.type) {
      case "CHARACTER_SPAWNED": {
        const spawned = p.character as { kind?: string; name?: string } | undefined;
        if (spawned && spawned.kind !== "player") {
          parts.push(`${spawned.name ?? "一个身影"}出现在${locationName(state, event.actorId ? state.characters.get(event.actorId)?.locationId : undefined)}。`);
        }
        break;
      }
      case "PLAYER_MOVED":
        parts.push(`你前往${locationName(state, String(p.toLocationId))}。`);
        sceneTitle = locationName(state, String(p.toLocationId));
        break;
      case "CHARACTER_TALKED": {
        const speaker = nameOf(state, String(p.characterId));
        const topic = String(p.topic ?? "");
        dialogue.push({ characterId: String(p.characterId), text: topic ? `关于「${topic}」……` : "（沉默地点了点头）" });
        parts.push(`你与${speaker}交谈。`);
        break;
      }
      case "RELATION_CHANGED": {
        // 方向：subjectId 是持有关系方（通常为 NPC），targetId 是被看待的一方（玩家）
        const dimension = DIMENSION_LABELS[String(p.dimension)] ?? "关系";
        const rising = Number(p.delta) >= 0;
        const subject = state.characters.get(String(p.subjectId));
        if (subject && subject.kind !== "player") {
          parts.push(`${subject.name}对你的${dimension}有所${rising ? "提升" : "下降"}。`);
        } else {
          parts.push(`你与${nameOf(state, String(p.targetId))}的${dimension}有所${rising ? "提升" : "下降"}。`);
        }
        break;
      }
      case "FAVORABILITY_CHANGED": {
        // 方向同 RELATION_CHANGED：subjectId = NPC、targetId = 玩家；
        // 档位标签取 valueAfter（缺省按归约后的当前好感），升降方向按 delta 正负
        const npc = nameOf(state, String(p.subjectId));
        const valueAfter = p.valueAfter === undefined ? undefined : Number(p.valueAfter);
        const current = favorabilityOf(state, String(p.subjectId), String(p.targetId));
        const tier = favorabilityTier(valueAfter ?? current);
        parts.push(
          Number(p.delta) >= 0
            ? `${npc}对你更亲近了（${tier.label}）。`
            : `${npc}对你冷淡了下来（${tier.label}）。`,
        );
        break;
      }
      case "QUEST_ACCEPTED":
        parts.push(`你接受了任务「${state.quests.get(String(p.questId))?.title ?? String(p.questId)}」。`);
        break;
      case "QUEST_COMPLETED":
        parts.push(`任务「${state.quests.get(String(p.questId))?.title ?? String(p.questId)}」已完成。`);
        break;
      case "QUEST_FAILED":
        parts.push(`任务「${state.quests.get(String(p.questId))?.title ?? String(p.questId)}」失败。`);
        break;
      case "DAMAGE_APPLIED":
        parts.push(`${nameOf(state, String(p.targetId))}受到 ${Number(p.amount)} 点伤害。`);
        break;
      case "CHARACTER_DIED":
        parts.push(`${nameOf(state, String(p.characterId))}倒下了。`);
        break;
      case "CHARACTER_HEALED":
        parts.push(`你恢复了生命。`);
        break;
      case "ITEM_ACQUIRED":
        parts.push(`你获得了${state.world.items.find((i) => i.id === p.itemId)?.name ?? String(p.itemId)}。`);
        break;
      case "GOLD_CHANGED":
        parts.push(`${Number(p.delta) >= 0 ? "你获得" : "你花费"}了 ${Math.abs(Number(p.delta))} 金币。`);
        break;
      case "EXPERIENCE_GAINED":
        parts.push(`你获得了 ${Number(p.amount)} 点经验。`);
        break;
      case "LEVEL_UP":
        parts.push(`你升到了 ${Number(p.toLevel)} 级。`);
        break;
      case "WORLD_TIME_ADVANCED":
        parts.push(`时间流逝，现在是第 ${Math.floor(Number(p.to) / (24 * 60)) + 1} 天。`);
        break;
      case "PROMISE_MADE":
        parts.push(`你做出了一个承诺。`);
        break;
      default:
        if (event.type.startsWith("PLUGIN:")) {
          parts.push(`（${event.type.replace(/^PLUGIN:/, "")}）`);
        }
        break;
    }
  }

  const narration = parts.length > 0 ? parts.join("") : "一切如常。";
  return { narration, dialogue, sceneTitle };
}

export function buildNarrativeEntry(
  worldId: string,
  timelineId: string,
  turnId: string,
  events: GameEvent[],
  state: GameState,
): NarrativeEntry {
  const narration = narrateLocally(events, state);
  const lastSeq = events.reduce((max, e) => Math.max(max, e.seq), state.lastEventSeq);
  return {
    id: uuid(),
    worldId,
    timelineId,
    turnId,
    seq: lastSeq,
    sceneTitle: narration.sceneTitle,
    narration: narration.narration,
    dialogue: narration.dialogue,
    eventIds: events.map((e) => e.id),
    createdAt: Date.now(),
  };
}
