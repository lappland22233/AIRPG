/**
 * 本地叙事生成器（无 AI 时的确定性叙事）。
 * 由已提交事件生成可读中文叙述与对话，写入叙事历史。
 * AI 可用时由 ai-service 生成叙事；本模块保证离线可玩。
 */

import type { DialogueLine, GameEvent, NarrativeEntry } from "@/types";
import { uuid } from "@/db/uuid";
import type { GameState } from "@/modules/engine/game-state";
import { favorabilityOf, favorabilityTier } from "@/modules/relations/favorability";
import { buildGreetings } from "@/modules/relations/greetings";
import { findPlayerIn } from "@/modules/engine/state-utils";
import { fnv1a32 } from "@/utils/hash";

/** 关系维度中文名（RELATION_CHANGED 叙述用） */
const DIMENSION_LABELS: Record<string, string> = {
  trust: "信任",
  hostility: "敌意",
  respect: "尊重",
  affection: "好感",
};

/**
 * 本地对白池：AI 不可用或对白通道失败时的兜底。
 *
 * 三条约束：① 必须是「说出口的话」，不能是动作括号；② 不解释设定、不总结情绪；
 * ③ 按好感档位区分态度，避免所有 NPC 一个腔调（这正是 AI 味的典型症状）。
 */
const LOCAL_LINES: Record<"close" | "warm" | "neutral" | "distant" | "cold", string[]> = {
  close: ["你来了就好，我正想找你。", "这事我替你担着。", "别急着走，先坐会儿。", "你说的我记下了。"],
  warm: ["你要问的事，我大概知道一点。", "这地方最近不太平，小心些。", "有话直说，我听着。", "这事我得想想。"],
  neutral: ["你想知道什么？", "我听着。", "说下去。", "你想怎么做？"],
  distant: ["有什么事？", "你先说说。", "我听着。", "说吧，我时间不多。"],
  cold: ["有话直说。", "我听着，不过别太久。", "什么事？", "我还有事，长话短说。"],
};

const TOPIC_LINES: Record<"close" | "warm" | "neutral" | "distant" | "cold", (topic: string) => string> = {
  close: (topic) => `关于${topic}，你想怎么做？`,
  warm: (topic) => `${topic}？你先说说你知道什么。`,
  neutral: (topic) => `关于${topic}，你想知道什么？`,
  distant: (topic) => `${topic}……你打听这个做什么？`,
  cold: (topic) => `关于${topic}，你有什么要问的？`,
};

/** 按好感档位与事件序号确定性地选一条本地台词（刷新可复现） */
function localLineFor(state: GameState, npcId: string, topic: string, seq: number, message = ""): string {
  const player = findPlayerIn(state.characters.values());
  const npc = state.characters.get(npcId);
  const question = `${topic} ${message}`;
  // Only identify a place both characters actually occupy. The offline fallback
  // cannot invent NPC knowledge, consent, or the result of a request.
  if (npc && player && npc.locationId === player.locationId && /这里(?:是|叫|叫什么|什么地方)|这(?:是|叫什么)地方|这是哪里|这是什么地方|这里是哪里/.test(question)) {
    const location = state.world.locations.find(item => item.id === npc.locationId);
    if (location) return `这里是${location.name}。`;
  }
  if (state.world.godMode?.enabled) return topic ? `好，关于${topic}，我配合你。` : "好，我按你的意思来。";
  const tier = favorabilityTier(player ? favorabilityOf(state, npcId, player.id) : 0);
  if (topic) return TOPIC_LINES[tier.key](topic);
  const lines = LOCAL_LINES[tier.key];
  return lines[fnv1a32(`${npcId}#${seq}#${topic}`) % lines.length];
}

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
      case "PRIVATE_SCENE_ENTERED": {
        const npcName = nameOf(state, String(p.participantId));
        sceneTitle = locationName(state, String(p.newLocationId));
        parts.push(`你和${npcName}一起前往${sceneTitle}，其他人在原处等候。`);
        break;
      }
      case "PLAYER_MOVED":
        parts.push(`你前往${locationName(state, String(p.toLocationId))}。`);
        sceneTitle = locationName(state, String(p.toLocationId));
        break;
      case "NPC_MOVED": {
        const npcName = nameOf(state, String(p.characterId));
        const destination = locationName(state, String(p.toLocationId));
        parts.push(`${npcName}离开了这里，前往${destination}。`);
        sceneTitle = destination;
        break;
      }
      case "PLAYER_INTENT_DECLARED":
        parts.push(state.world.godMode?.enabled
          ? `你的剧情设定：${String(p.intent)}。`
          : `你尝试：${String(p.intent)}。这次尝试已记录，结果尚未判定。`);
        break;
      case "CHARACTER_TALKED": {
        const npcId = String(p.characterId);
        const speaker = nameOf(state, npcId);
        const topic = String(p.topic ?? "").trim();
        dialogue.push({ characterId: npcId, text: localLineFor(state, npcId, topic, event.seq, String(p.message ?? "")) });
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
      case "CHARACTER_INCAPACITATED":
        parts.push(`${nameOf(state, String(p.characterId))}被击倒了。`);
        break;
      case "CHARACTER_RECOVERED":
        parts.push(`${nameOf(state, String(p.characterId))}恢复了行动能力。`);
        break;
      case "CHARACTER_HEALED": {
        const target = state.characters.get(String(p.targetId));
        parts.push(`${target?.kind === "player" ? "你" : nameOf(state, String(p.targetId))}恢复了生命。`);
        break;
      }
      case "ITEM_ACQUIRED": {
        const recipient = event.actorId ? state.characters.get(event.actorId) : undefined;
        parts.push(`${recipient && recipient.kind !== "player" ? recipient.name : "你"}获得了${state.world.items.find((i) => i.id === p.itemId)?.name ?? String(p.itemId)}。`);
        break;
      }
      case "GOLD_CHANGED": {
        const owner = event.actorId ? state.characters.get(event.actorId) : undefined;
        const subject = owner && owner.kind !== "player" ? owner.name : "你";
        const verb = Number(p.delta) >= 0 ? "获得" : subject === "你" ? "花费" : "失去";
        const currency = state.world.currencies.find((item) => item.id === p.currencyId)?.name ?? "金币";
        parts.push(`${subject}${verb}了 ${Math.abs(Number(p.delta))} ${currency}。`);
        break;
      }
      case "LOOT_DROPPED":
        parts.push("战利品留在原地，等待领取。");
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
      case "ITEM_REMOVED": {
        const owner = event.actorId ? state.characters.get(event.actorId) : undefined;
        const subject = owner && owner.kind !== "player" ? owner.name : "你";
        const item = state.world.items.find((i) => i.id === p.itemId)?.name ?? String(p.itemId);
        parts.push(`${subject}失去了${item}。`);
        break;
      }
      case "ITEM_CONSUMED": {
        const item = state.world.items.find((i) => i.id === p.itemId)?.name ?? String(p.itemId);
        parts.push(`你使用了${item}。`);
        break;
      }
      case "ITEM_EQUIPPED": {
        const item = state.world.items.find((i) => i.id === p.itemId)?.name ?? String(p.itemId);
        parts.push(`你装备了${item}。`);
        break;
      }
      case "ITEM_UNEQUIPPED": {
        const item = state.world.items.find((i) => i.id === p.itemId)?.name ?? String(p.itemId);
        parts.push(`你卸下了${item}。`);
        break;
      }
      case "ITEM_CRAFTED": {
        const recipe = String(p.recipeName ?? "物品");
        parts.push(`你成功打造了${recipe}。`);
        break;
      }
      case "ITEM_REPAIRED": {
        parts.push(`你修缮了装备，恢复了耐久度。`);
        break;
      }
      case "RESOURCE_RESTORED": {
        const target = state.characters.get(String(p.targetId));
        const resLabel = p.resource === "mp" ? "法力" : p.resource === "sp" ? "体力" : "精力";
        parts.push(`${target?.kind === "player" ? "你" : nameOf(state, String(p.targetId))}恢复了${resLabel}。`);
        break;
      }
      case "CHARACTER_REVIVED": {
        parts.push(`${nameOf(state, String(p.characterId))}复活并重新站了起来。`);
        break;
      }
      case "QUEST_STAGE_CHANGED": {
        const quest = state.quests.get(String(p.questId));
        parts.push(`任务「${quest?.title ?? String(p.questId)}」阶段推进。`);
        break;
      }
      case "QUEST_OBJECTIVE_PROGRESS": {
        const quest = state.quests.get(String(p.questId));
        parts.push(`任务「${quest?.title ?? String(p.questId)}」目标更新：${Number(p.current)}/${Number(p.required)}。`);
        break;
      }
      case "QUEST_ABANDONED": {
        parts.push(`你放弃了任务「${state.quests.get(String(p.questId))?.title ?? String(p.questId)}」。`);
        break;
      }
      case "PROMISE_FULFILLED": {
        parts.push(`你兑现了承诺。`);
        break;
      }
      case "PROMISE_BROKEN": {
        parts.push(`承诺已违背。`);
        break;
      }
      case "POI_INTERACTED": {
        parts.push(`你调查了此处的特殊痕迹（${String(p.result ?? "交互完成")}）。`);
        break;
      }
      case "TRAVEL_ENCOUNTER_TRIGGERED": {
        parts.push(`在行进途中遭遇了突发状况！`);
        break;
      }
      case "SERVICE_FEE_PAID": {
        parts.push(`你支付了费用并享受了相关服务。`);
        break;
      }
      case "TALENT_ALLOCATED": {
        parts.push(`你分配了天赋点数，强化了自身能力。`);
        break;
      }
      case "COMPANION_RECRUITED": {
        parts.push(`${nameOf(state, String(p.characterId ?? p.newNpcId))}加入了队伍。`);
        break;
      }
      case "COMPANION_DISMISSED": {
        parts.push(`${nameOf(state, String(p.characterId))}离开了队伍。`);
        break;
      }
      case "COMBAT_STARTED": {
        parts.push(`战斗打响！`);
        break;
      }
      case "COMBAT_ENDED": {
        parts.push(`战斗结束。`);
        break;
      }
      case "LOOT_CLAIMED": {
        parts.push(`你收纳了战利品。`);
        break;
      }
      case "FACTION_REPUTATION_CHANGED": {
        const faction = state.world.factions.find((f) => f.id === p.factionId)?.name ?? String(p.factionId);
        const rising = Number(p.delta) >= 0;
        parts.push(`你在势力「${faction}」中的声望有所${rising ? "提升" : "下降"}。`);
        break;
      }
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

/** 本地对白兜底：对白通道失败时只补台词，不覆盖已生成的旁白 */
export function buildLocalDialogue(events: GameEvent[], state: GameState): DialogueLine[] {
  const seen = new Set<string>();
  const out: DialogueLine[] = [];
  for (const line of narrateLocally(events, state).dialogue) {
    if (seen.has(line.characterId)) continue;
    seen.add(line.characterId);
    out.push(line);
  }
  // 本轮事件没有产生对白（例如 wait/rest）但场景里有人：至少让在场 NPC 说一句，
  // 否则「对白失败改为本地对白」在玩家看来仍然是一片沉默。
  if (out.length === 0) {
    const player = findPlayerIn(state.characters.values());
    if (player) {
      for (const line of buildGreetings(state, player.locationId, 2)) {
        if (seen.has(line.characterId)) continue;
        seen.add(line.characterId);
        out.push(state.world.godMode?.enabled ? { ...line, text: "我听着，你说。" } : line);
      }
    }
  }
  return out;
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
    locationId: findPlayerIn(state.characters.values())?.locationId,
    narration: narration.narration,
    dialogue: narration.dialogue,
    eventIds: events.map((e) => e.id),
    // 记录事件类型：后续的重复检测/停滞检测与导演需要它（旧条目缺省 = 空数组）
    eventTypes: events.map((e) => e.type),
    createdAt: Date.now(),
  };
}
