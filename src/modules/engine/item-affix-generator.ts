/**
 * 装备随机词缀生成系统 (Item Affix Generator)
 * 为战利品与打造装备提供前缀 (Prefix) 与后缀 (Suffix) 随机词缀池。
 */

import type { ItemAffix, ItemInstance } from "@/types";

export interface AffixTemplate {
  id: string;
  name: string;
  type: "prefix" | "suffix";
  stat: string;
  min: number;
  max: number;
}

export const PREFIX_POOL: readonly AffixTemplate[] = [
  { id: "p_sharp", name: "锋锐的", type: "prefix", stat: "attack", min: 3, max: 8 },
  { id: "p_sturdy", name: "强固的", type: "prefix", stat: "defense", min: 3, max: 7 },
  { id: "p_nimble", name: "迅捷的", type: "prefix", stat: "agility", min: 2, max: 5 },
  { id: "p_vital", name: "活力的", type: "prefix", stat: "constitution", min: 2, max: 5 },
];

export const SUFFIX_POOL: readonly AffixTemplate[] = [
  { id: "s_giants", name: "巨人之", type: "suffix", stat: "strength", min: 2, max: 6 },
  { id: "s_intellect", name: "智者之", type: "suffix", stat: "intelligence", min: 2, max: 6 },
  { id: "s_protection", name: "守护之", type: "suffix", stat: "defense", min: 2, max: 6 },
  { id: "s_assassin", name: "刺客之", type: "suffix", stat: "attack", min: 3, max: 8 },
];

/**
 * 依据稀有度生成随机词缀
 * - common: 0
 * - uncommon / magic: 1 个前缀或后缀
 * - rare: 1 前缀 + 1 后缀
 * - epic / legendary: 2 词缀
 */
export function generateRandomAffixes(
  rarity: string,
  random: { next: () => number } = { next: () => Math.random() },
): ItemAffix[] {
  const affixes: ItemAffix[] = [];
  let prefixCount = 0;
  let suffixCount = 0;

  if (rarity === "uncommon" || rarity === "magic") {
    if (random.next() < 0.5) prefixCount = 1;
    else suffixCount = 1;
  } else if (rarity === "rare") {
    prefixCount = 1;
    suffixCount = 1;
  } else if (rarity === "epic" || rarity === "legendary" || rarity === "unique") {
    prefixCount = 1 + (random.next() < 0.5 ? 1 : 0);
    suffixCount = 2 - (prefixCount - 1);
  }

  const pickFromPool = (pool: readonly AffixTemplate[], count: number, type: "prefix" | "suffix") => {
    const available = [...pool];
    for (let i = 0; i < count && available.length > 0; i++) {
      const idx = Math.floor(random.next() * available.length);
      const tpl = available.splice(idx, 1)[0];
      const value = tpl.min + Math.floor(random.next() * (tpl.max - tpl.min + 1));
      affixes.push({
        id: `${tpl.id}_${value}`,
        name: tpl.name,
        type,
        stat: tpl.stat,
        value,
      });
    }
  };

  pickFromPool(PREFIX_POOL, prefixCount, "prefix");
  pickFromPool(SUFFIX_POOL, suffixCount, "suffix");

  return affixes;
}

/**
 * 将词缀绑定至装备实例，并设置初始最大耐久度
 */
export function applyAffixesToItem(
  instance: ItemInstance,
  affixes: ItemAffix[],
  maxDurability = 100,
): ItemInstance {
  instance.affixes = affixes;
  instance.maxDurability = maxDurability;
  if (instance.durability === undefined) {
    instance.durability = maxDurability;
  }
  return instance;
}
