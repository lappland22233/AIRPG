/**
 * 开局世界基因种子引擎 (World Genesis Seeding Engine)。
 *
 * 在创建新游戏或新时间线时，依据输入的字符串种子生成确定性伪随机流，
 * 对世界的初始地缘政治、开局宏观环境与初始流言知识网络进行微调扰动，
 * 达成「同一世界设定下、不同种子提供截然不同的多周目体验」。
 */

import { SeedableRandom } from "./random-source";
import { clamp } from "./attribute-calculator";
import type { GameState } from "./game-state";

export const ENVIRONMENT_CONDITIONS = ["drought", "festival", "beast_tide", "prosperous"] as const;
export type EnvironmentCondition = typeof ENVIRONMENT_CONDITIONS[number];

export interface GenesisRumor {
  id: string;
  topic: string;
  claim: string;
}

export const ARCHETYPAL_RUMORS: GenesisRumor[] = [
  {
    id: "rumor-ancient-tomb",
    topic: "古代遗迹",
    claim: "传闻荒野与旧城交界处的地底有一处未被发掘的远古密室，藏有失落的秘宝。",
  },
  {
    id: "rumor-faction-tension",
    topic: "势力密谋",
    claim: "酒馆里有人私下议论，各大势力的代表正在暗中集结，边境哨所的气氛十分紧张。",
  },
  {
    id: "rumor-rare-beast",
    topic: "异兽出没",
    claim: "猎人们在森林深处目击到带有奇异元素光泽的魔兽残迹，似乎有异宝在此出世。",
  },
  {
    id: "rumor-lost-caravan",
    topic: "商队失踪",
    claim: "一支运送珍贵炼金素材与稀有装备的商队在山道附近失联，赏金猎人正蠢蠢欲动。",
  },
];

/** 32 位 FNV-1a 字符串哈希算法，将任意种子字符串转换为 32 位无符号整数 */
export function hashStringToSeed(str: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export interface GenesisSeedingResult {
  seed: string;
  factionAdjustments: Record<string, number>;
  rumorsSeeded: Array<{ npcId: string; rumorId: string }>;
  environmentCondition: EnvironmentCondition;
}

/**
 * 执行开局世界基因种子播撒：
 * 1. 势力初始关系扰动 (±15 ~ ±30)
 * 2. 宏观环境变故标签 (drought / festival / beast_tide / prosperous)
 * 3. 初始 NPC 流言情报网络差异化播撒
 */
export function applyGenesisSeeding(state: GameState, seed: string): GenesisSeedingResult {
  state.genesisSeed = seed;
  const numSeed = hashStringToSeed(seed);
  const prng = new SeedableRandom(numSeed);

  // 1. 势力初始关系微调 (±15 ~ ±30)
  const factionAdjustments: Record<string, number> = {};
  for (const faction of state.world.factions ?? []) {
    const magnitude = prng.int(15, 30);
    const sign = prng.chance(0.5) ? 1 : -1;
    const delta = sign * magnitude;
    factionAdjustments[faction.id] = delta;

    const baseRelation = state.factionRelations[faction.id] ?? faction.defaultRelation ?? 0;
    state.factionRelations[faction.id] = clamp(baseRelation + delta, -100, 100);
  }

  // 2. 宏观起始环境变故标签
  const envIndex = prng.int(0, ENVIRONMENT_CONDITIONS.length - 1);
  const environmentCondition = ENVIRONMENT_CONDITIONS[envIndex];
  state.environmentConditions = [environmentCondition];

  // 3. 初始流言播撒给部分 NPC (knowledgeKind: "rumor")
  const npcs = [...state.characters.values()].filter((c) => c.kind === "npc");
  const rumorsSeeded: Array<{ npcId: string; rumorId: string }> = [];

  if (npcs.length > 0 && ARCHETYPAL_RUMORS.length > 0) {
    // 随机选取 2-3 条流言
    const rumorCount = Math.min(ARCHETYPAL_RUMORS.length, prng.int(2, 3));
    // 洗牌抽选
    const shuffledRumors = [...ARCHETYPAL_RUMORS].sort(() => prng.next() - 0.5);
    const selectedRumors = shuffledRumors.slice(0, rumorCount);

    for (const rumor of selectedRumors) {
      // 随机分配给一名 NPC
      const targetNpc = npcs[prng.int(0, npcs.length - 1)];
      if (!targetNpc.knowledge.some((k) => k.factId === rumor.id)) {
        targetNpc.knowledge.push({
          factId: rumor.id,
          sourceEventId: "genesis-seed",
          knowledgeKind: "rumor",
          learnedAt: state.worldTime,
        });
        rumorsSeeded.push({ npcId: targetNpc.id, rumorId: rumor.id });
      }
    }
  }

  return {
    seed,
    factionAdjustments,
    rumorsSeeded,
    environmentCondition,
  };
}
