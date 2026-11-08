/**
 * 属性计算器：基础 + 装备加成 + 临时效果 + 被动特技 → 最终属性（分离存储，不重复叠加）。
 * 衍生属性（HP/MP/体力/攻击/防御上限）由规则公式求值。
 */

import type { AttributeDefinition, ItemDefinition, SkillDefinition, WorldRuleset } from "@/types/world";
import type { CharacterState, InventorySlot } from "@/types/character";
import type { ItemInstance } from "@/types/character";
import { formulaEvaluator, type FormulaScope } from "./formula/formula-evaluator";
import { formulaRegistry } from "./formula/formula-registry";

export function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** 最终属性 = clamp(基础 + 装备 + 临时 + 被动, min, max) */
export function computeFinalAttributes(
  base: Record<string, number>,
  equipmentBonuses: Record<string, number>,
  temporaryBonuses: Record<string, number>,
  definitions: AttributeDefinition[],
  passiveBonuses?: Record<string, number>,
): Record<string, number> {
  const final: Record<string, number> = {};
  for (const def of definitions) {
    const b = base[def.id] ?? def.defaultValue;
    const e = equipmentBonuses[def.id] ?? 0;
    const t = temporaryBonuses[def.id] ?? 0;
    const p = passiveBonuses?.[def.id] ?? 0;
    final[def.id] = clamp(b + e + t + p, def.min, def.max);
  }
  return final;
}

/** 装备加成汇总（遍历已装备物品实例） */
export function computeEquipmentBonuses(
  equipment: Record<string, string | null>,
  itemInstances: Map<string, ItemInstance>,
  itemDefs: Map<string, ItemDefinition>,
  attributeIds: string[],
): Record<string, number> {
  const bonuses: Record<string, number> = {};
  for (const id of attributeIds) bonuses[id] = 0;
  for (const instanceId of Object.values(equipment)) {
    if (!instanceId) continue;
    const item = itemInstances.get(instanceId);
    if (!item) continue;
    const isBroken = item.durability !== undefined && item.durability <= 0;
    const mult = isBroken ? 0.2 : 1.0;
    const def = itemDefs.get(item.itemId);
    if (def?.useEffects) {
      for (const effect of def.useEffects) {
        if (effect.kind === "attributeBonus") {
          const val = Math.floor(effect.amount * mult);
          bonuses[effect.attribute] = (bonuses[effect.attribute] ?? 0) + val;
        }
      }
    }
    // 词缀额外属性加成
    if (item.affixes) {
      for (const affix of item.affixes) {
        if (bonuses[affix.stat] !== undefined) {
          const val = Math.floor(affix.value * mult);
          bonuses[affix.stat] = (bonuses[affix.stat] ?? 0) + val;
        }
      }
    }
  }
  return bonuses;
}

/** 被动特技加成汇总（遍历角色已习得的 passive 技能中的永久属性加成） */
export function computePassiveBonuses(
  skills: Array<{ skillId: string; level: number }> | undefined,
  skillDefs: Map<string, SkillDefinition> | SkillDefinition[] | undefined,
  attributeIds: string[],
): Record<string, number> {
  const bonuses: Record<string, number> = {};
  for (const id of attributeIds) bonuses[id] = 0;
  if (!skills || !skillDefs) return bonuses;

  const defMap = Array.isArray(skillDefs)
    ? new Map(skillDefs.map((s) => [s.id, s]))
    : skillDefs;

  for (const learned of skills) {
    const def = defMap.get(learned.skillId);
    if (!def || def.type !== "passive" || !def.effects) continue;
    for (const effect of def.effects) {
      if (effect.kind === "attributeBonus" && !effect.temporary) {
        const lvl = Math.max(1, learned.level || 1);
        bonuses[effect.attribute] = (bonuses[effect.attribute] ?? 0) + (effect.amount * lvl);
      }
    }
  }
  return bonuses;
}

export interface DerivedStats {
  maxHp: number;
  maxMp: number;
  maxStamina: number;
  attack: number;
  defense: number;
  hitChance: number;
  critChance: number;
  critMultiplier: number;
}

/** 衍生属性：按规则公式求值。equipmentAggregates 提供装备攻击/防御汇总。 */
export function computeDerivedStats(
  finalAttributes: Record<string, number>,
  ruleset: WorldRuleset,
  equipmentAggregates: { attack: number; defense: number },
): DerivedStats {
  const scope: FormulaScope = { ...finalAttributes, ...equipmentAggregates };
  const evaluate = (expression: string): number => formulaEvaluator.evaluate(expression, scope);
  return {
    maxHp: Math.max(1, Math.floor(evaluate(ruleset.formulas.maxHp))),
    maxMp: Math.max(0, Math.floor(evaluate(ruleset.formulas.maxMp))),
    maxStamina: Math.max(0, Math.floor(evaluate(ruleset.formulas.maxStamina))),
    attack: Math.max(0, Math.floor(evaluate(ruleset.formulas.attack))),
    defense: Math.max(0, Math.floor(evaluate(ruleset.formulas.defense))),
    hitChance: evaluate(ruleset.formulas.hitChance),
    critChance: ruleset.formulas.critChance,
    critMultiplier: ruleset.formulas.critMultiplier,
  };
}

/** 全量重算角色的最终属性与衍生上限（装备变更/升级/技能学习/状态效果后调用） */
export function recalculateCharacter(
  character: CharacterState,
  definitions: AttributeDefinition[],
  ruleset: WorldRuleset,
  itemInstances: Map<string, ItemInstance>,
  itemDefs: Map<string, ItemDefinition>,
  skillDefs?: Map<string, SkillDefinition> | SkillDefinition[],
): CharacterState {
  const attributeIds = definitions.map((d) => d.id);
  const equipmentBonuses = computeEquipmentBonuses(character.equipment, itemInstances, itemDefs, attributeIds);
  const passiveBonuses = computePassiveBonuses(character.skills, skillDefs, attributeIds);
  const finalAttributes = computeFinalAttributes(
    character.baseAttributes,
    equipmentBonuses,
    character.temporaryBonuses,
    definitions,
    passiveBonuses,
  );
  const equipmentAttack = sumEffect(itemInstances, itemDefs, character.equipment, "attack");
  const equipmentDefense = sumEffect(itemInstances, itemDefs, character.equipment, "defense");
  const derived = computeDerivedStats(finalAttributes, ruleset, { attack: equipmentAttack, defense: equipmentDefense });
  return {
    ...character,
    equipmentBonuses,
    finalAttributes,
    maxHp: derived.maxHp,
    maxMp: derived.maxMp,
    maxStamina: derived.maxStamina,
    hp: Math.min(character.hp, derived.maxHp),
    mp: Math.min(character.mp, derived.maxMp),
    stamina: Math.min(character.stamina, derived.maxStamina),
  };
}

function sumEffect(
  itemInstances: Map<string, ItemInstance>,
  itemDefs: Map<string, ItemDefinition>,
  equipment: Record<string, string | null>,
  kind: "attack" | "defense",
): number {
  let total = 0;
  for (const instanceId of Object.values(equipment)) {
    if (!instanceId) continue;
    const item = itemInstances.get(instanceId);
    if (!item) continue;
    const isBroken = item.durability !== undefined && item.durability <= 0;
    const mult = isBroken ? 0.2 : 1.0;
    const def = itemDefs.get(item.itemId);
    if (def?.useEffects) {
      for (const effect of def.useEffects) {
        if (effect.kind === "custom" && effect.effectId === `equipment_${kind}`) {
          const amount = Number(effect.params?.amount ?? 0);
          total += Number.isFinite(amount) ? Math.floor(amount * mult) : 0;
        }
      }
    }
    if (item.affixes) {
      for (const affix of item.affixes) {
        if (affix.stat === kind) {
          total += Math.floor(affix.value * mult);
        }
      }
    }
  }
  return total;
}

/** 经验需求（等级公式） */
export function expRequiredForLevel(level: number): number {
  return Math.max(0, Math.floor(formulaRegistry.evaluate("expRequired", { level })));
}

/** 背包物品数量查询 */
export function countItem(inventory: InventorySlot[], itemId: string): number {
  return inventory.filter((s) => s.itemId === itemId).reduce((sum, s) => sum + s.quantity, 0);
}
