/**
 * 自动角色（队友与敌人）战斗战术 AI。
 * 综合评估血量危机、技能库、背包补给、守卫状态与目标威胁，生成合理的战术行动指令。
 */

import type { RandomSource } from "@/types";
import type { CombatState } from "@/types/combat-session";
import type { GameState } from "./game-state";
import type { CombatActionInput } from "./combat-turn";
import { canFight } from "./combat-events";
import { previewSkill } from "./skill-engine";

export function planCombatAiAction(
  state: GameState,
  combat: CombatState,
  actorId: string,
  _random?: RandomSource,
): CombatActionInput {
  const actor = state.characters.get(actorId);
  const participant = combat.participants.find((p) => p.characterId === actorId);
  if (!actor || !participant || !canFight(actor)) return { actorId, kind: "wait" };

  const allies = combat.participants
    .filter((p) => p.side === participant.side && canFight(state.characters.get(p.characterId)))
    .map((p) => state.characters.get(p.characterId)!)
    .filter(Boolean);

  const enemies = combat.participants
    .filter((p) => p.side !== participant.side && canFight(state.characters.get(p.characterId)))
    .map((p) => state.characters.get(p.characterId)!)
    .filter(Boolean);

  if (enemies.length === 0) return { actorId, kind: "wait" };

  const selfHpRatio = actor.hp / Math.max(1, actor.maxHp);

  // 1. 自身危机自救：血量 ≤ 40% 时优先使用背包治疗药品
  if (selfHpRatio <= 0.40) {
    for (const slot of actor.inventory) {
      if (slot.quantity <= 0) continue;
      const itemDef = state.world.items.find((i) => i.id === slot.itemId);
      if (
        itemDef?.consumable &&
        itemDef.useEffects?.some((e) => e.kind === "heal" || (e.kind as string) === "restoreHp")
      ) {
        return { actorId, kind: "item", itemId: itemDef.id };
      }
    }
  }

  // 2. 治疗技能优先：自己或队友血量告急（≤ 50%）时施放治疗技能
  const woundedAllies = [...allies].sort((a, b) => a.hp / a.maxHp - b.hp / b.maxHp);
  const mostWounded = woundedAllies[0];
  if (mostWounded && mostWounded.hp / mostWounded.maxHp <= 0.50) {
    for (const learned of actor.skills) {
      const skillDef = state.world.skills.find((s) => s.id === learned.skillId);
      if (!skillDef || skillDef.type !== "active") continue;
      const isHealing =
        skillDef.effects?.some((e) => e.kind === "heal" || (e.kind as string) === "restoreHp") ||
        /治疗|治愈|heal|recover|cure/i.test(skillDef.name);
      if (!isHealing) continue;

      const preview = previewSkill(state, actorId, skillDef.id, combat);
      if (!preview.available) continue;

      if (mostWounded.id === actor.id && (preview.target === "self" || preview.target === "ally" || preview.target === "any")) {
        return { actorId, kind: "skill", skillId: skillDef.id, targetId: actor.id };
      }
      if (mostWounded.id !== actor.id && (preview.target === "ally" || preview.target === "any")) {
        return { actorId, kind: "skill", skillId: skillDef.id, targetId: mostWounded.id };
      }
    }
  }

  // 3. 进攻性与增益技能施放
  for (const learned of actor.skills) {
    const skillDef = state.world.skills.find((s) => s.id === learned.skillId);
    if (!skillDef || skillDef.type !== "active") continue;
    const preview = previewSkill(state, actorId, skillDef.id, combat);
    if (!preview.available) continue;

    // 伤害与减益类技能指向敌方
    if (
      preview.target === "enemy" ||
      skillDef.target === "enemy" ||
      skillDef.damageMultiplier ||
      skillDef.effects?.some((e) => e.kind === "damage")
    ) {
      // 优先攻击未防御且血量较低的敌怪
      const sortedEnemies = [...enemies].sort((a, b) => {
        const pa = combat.participants.find((p) => p.characterId === a.id);
        const pb = combat.participants.find((p) => p.characterId === b.id);
        if (pa?.guarding !== pb?.guarding) return pa?.guarding ? 1 : -1;
        return a.hp / Math.max(1, a.maxHp) - b.hp / Math.max(1, b.maxHp);
      });
      const targetEnemy = sortedEnemies[0] ?? enemies[0];
      return { actorId, kind: "skill", skillId: skillDef.id, targetId: targetEnemy.id };
    }

    // 增益类技能指向自身
    if (
      (preview.target === "self" || preview.target === "ally") &&
      skillDef.effects?.some((e) => e.kind === "addStatus" || e.kind === "attributeBonus")
    ) {
      const hasEffect = actor.statusEffects.some((se) =>
        skillDef.effects?.some((e) => "effectId" in e && e.effectId === se.effectId),
      );
      if (!hasEffect) {
        return { actorId, kind: "skill", skillId: skillDef.id, targetId: actor.id };
      }
    }
  }

  // 4. 危机防御：HP ≤ 25%，无可用恢复手段，且未处于防御姿态时选择防御
  if (selfHpRatio <= 0.25 && !participant.guarding && participant.actionPoints === 1) {
    return { actorId, kind: "defend" };
  }

  // 5. 战术普攻（优先打击未防御且血量较低的敌方目标）
  const sortedEnemies = [...enemies].sort((a, b) => {
    const pa = combat.participants.find((p) => p.characterId === a.id);
    const pb = combat.participants.find((p) => p.characterId === b.id);
    if (pa?.guarding !== pb?.guarding) return pa?.guarding ? 1 : -1;
    return a.hp / Math.max(1, a.maxHp) - b.hp / Math.max(1, b.maxHp);
  });
  const target = sortedEnemies[0] ?? enemies[0];

  return { actorId, kind: "attack", targetId: target.id };
}
