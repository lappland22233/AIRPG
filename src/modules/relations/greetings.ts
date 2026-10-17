/**
 * NPC 主动招呼：玩家进入有 NPC 的地点时，NPC 按对玩家的好感度档次主动出台词。
 *
 * **纯表现层**：不产生事件、不写权威状态（避免误推进 talk 类任务目标），
 * 产出的对白由 game store 并进 `NarrativeEntry.dialogue`，随叙事历史持久化，刷新不重复。
 *
 * 台词确定性：同一天 + 同一 NPC 取同一条（用哈希取模，**不用 `Math.random`**），
 * 保证刷新后可复现、叙事稳定。
 */

import type { CharacterState } from "@/types/character";
import type { EntityId } from "@/types/common";
import { readWorldClock } from "@/modules/engine/time-engine";
import { favorabilityOf, favorabilityTier, type FavorabilityTier } from "./favorability";

export interface GreetingLine {
  characterId: EntityId;
  text: string;
  emotion?: string;
}

/** 每档 3~4 句台词，随好感度变化内容 */
const GREETINGS: Record<FavorabilityTier, { emotion: string; lines: string[] }> = {
  close: {
    emotion: "欣喜",
    lines: [
      "你可算来了，我给你留了位置。",
      "正念叨你呢，快过来坐。",
      "今天风大，你一路上还好吧？",
      "看到你没事我就放心了。",
    ],
  },
  warm: {
    emotion: "友好",
    lines: ["哟，今天也来了。", "来了？最近还好吗。", "正好，我这儿刚有点新鲜事。"],
  },
  neutral: {
    emotion: "平静",
    lines: ["嗯。", "你好。", "有事吗？"],
  },
  distant: {
    emotion: "冷淡",
    lines: ["……有事？", "又是你。", "我这儿还忙着。"],
  },
  cold: {
    emotion: "厌恶",
    lines: ["（别过脸去，没有说话）", "离我远点。", "哼。"],
  },
};

/** 32 位 FNV-1a：纯整数位运算，保证同输入同结果（叙事层确定性取模用） */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 找出玩家角色（kind === "player"）；找不到则不做招呼（无法判定好感度方向） */
function playerOf(characters: Map<string, CharacterState>): CharacterState | undefined {
  for (const c of characters.values()) {
    if (c.kind === "player") return c;
  }
  return undefined;
}

/**
 * 生成进入地点时的主动招呼。
 *
 * @param state 权威状态（只读）
 * @param locationId 刚进入的地点
 * @param limit 最多几句（避免刷屏，默认 3）
 */
export function buildGreetings(
  state: { characters: Map<string, CharacterState>; worldTime: number },
  locationId: EntityId,
  limit = 3,
): GreetingLine[] {
  const player = playerOf(state.characters);
  if (!player || limit <= 0) return [];

  const day = readWorldClock(state.worldTime).day;
  const npcs = [...state.characters.values()]
    .filter((c) => c.kind === "npc" && c.alive && c.locationId === locationId)
    .slice(0, limit);

  return npcs.map((npc) => {
    const favor = favorabilityOf(state, npc.id, player.id);
    const tier = favorabilityTier(favor);
    const pool = GREETINGS[tier.key];
    const idx = hash32(`${npc.id}#${day}`) % pool.lines.length;
    return { characterId: npc.id, text: pool.lines[idx], emotion: pool.emotion };
  });
}
