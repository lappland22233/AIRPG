import { deepClone } from "@/db/clone";
import type { CharacterState, GameEvent, RelationshipState } from "@/types";
import { isFiniteNumber } from "@/utils/safe-num";
import { clamp } from "../attribute-calculator";
import { clampFavorability } from "../favorability";
import type { GameState } from "../game-state";
import { requireCharacter, recalc, levelCapOf } from "./reducer-utils";

export function applyCharacterEvent(state: GameState, event: GameEvent): boolean {
  const p = event.payload;
  switch (event.type) {
    case "CHARACTER_SPAWNED": {
      // 角色进入世界：载荷携带完整角色状态快照（创建时机只有一次）
      const spawned = deepClone(p.character) as unknown as CharacterState;
      if (spawned?.id) {
        spawned.timelineId = state.timelineId;
        state.characters.set(spawned.id, spawned);
      }
      return true;
    }
    case "DAMAGE_APPLIED": {
      // P0 NaN 防御：非有限数的 amount 直接跳过事件，杜绝 hp NaN 永久污染
      if (!isFiniteNumber(Number(p.amount))) return true;
      const c = requireCharacter(state, String(p.targetId));
      const amount = Math.max(0, Math.floor(Number(p.amount)));
      c.hp = clamp(c.hp - amount, 0, c.maxHp);
      if (c.hp <= 0 && c.alive) {
        if (p.defeatMode === "incapacitated") {
          c.actionState = "incapacitated";
        } else {
          // 历史事件无 defeatMode，继续保留当时的死亡事实。
          c.alive = false;
          c.actionState = "dead";
          c.deathInfo = { cause: String(p.damageType ?? "伤害"), occurredAt: state.worldTime, eventId: event.id };
        }
      }
      return true;
    }
    case "CHARACTER_HEALED": {
      // P0 NaN 防御：非有限数的 amount 直接跳过
      if (!isFiniteNumber(Number(p.amount))) return true;
      const c = requireCharacter(state, String(p.targetId));
      c.hp = clamp(c.hp + Math.max(0, Math.floor(Number(p.amount))), 0, c.maxHp);
      if (c.alive && c.hp > 0 && c.actionState === "incapacitated") c.actionState = "idle";
      return true;
    }
    case "RESOURCE_RESTORED": {
      // P0 NaN 防御：非有限数的 amount 直接跳过
      if (!isFiniteNumber(Number(p.amount))) return true;
      const c = requireCharacter(state, String(p.targetId));
      const resource = String(p.resource);
      const amount = Math.max(0, Math.floor(Number(p.amount)));
      if (resource === "mp") c.mp = clamp(c.mp + amount, 0, c.maxMp);
      else if (resource === "stamina") c.stamina = clamp(c.stamina + amount, 0, c.maxStamina);
      return true;
    }
    case "CHARACTER_DIED": {
      const c = requireCharacter(state, String(p.characterId));
      c.alive = false;
      c.actionState = "dead";
      c.hp = 0;
      c.deathInfo = { cause: String(p.cause), occurredAt: state.worldTime, eventId: event.id };
      return true;
    }
    case "CHARACTER_INCAPACITATED": {
      const c = requireCharacter(state, String(p.characterId));
      if (c.alive) {
        c.hp = 0;
        c.actionState = "incapacitated";
      }
      return true;
    }
    case "CHARACTER_RECOVERED": {
      const c = requireCharacter(state, String(p.characterId));
      if (c.alive && c.actionState === "incapacitated") {
        // P0 NaN 防御：非有限数的 hp 回退为 1（最低复活值）
        const rawHp = Number(p.hp ?? 1);
        c.hp = Math.min(c.maxHp, Math.max(1, isFiniteNumber(rawHp) ? Math.floor(rawHp) : 1));
        c.actionState = "idle";
      }
      return true;
    }
    case "CHARACTER_REVIVED": {
      // 复活：仅规则允许时产生（事件为 restricted 级）
      const c = requireCharacter(state, String(p.characterId));
      c.alive = true;
      c.actionState = "idle";
      c.hp = c.maxHp;
      c.deathInfo = undefined;
      return true;
    }
    case "STATUS_EFFECT_ADDED": {
      const c = requireCharacter(state, String(p.characterId));
      c.statusEffects.push({
        effectId: String(p.effectId),
        sourceEventId: event.id,
        remainingTurns: p.remainingTurns === undefined ? undefined : Number(p.remainingTurns),
      });
      return true;
    }
    case "STATUS_EFFECT_REMOVED": {
      const c = requireCharacter(state, String(p.characterId));
      c.statusEffects = c.statusEffects.filter((e) => e.effectId !== String(p.effectId));
      return true;
    }
    case "EXPERIENCE_GAINED": {
      // P0 NaN 防御：非有限数的 amount 直接跳过
      if (!isFiniteNumber(Number(p.amount))) return true;
      const c = requireCharacter(state, String(p.characterId));
      c.experience += Math.max(0, Math.floor(Number(p.amount)));
      return true;
    }
    case "LEVEL_UP": {
      const c = requireCharacter(state, String(p.characterId));
      // 防御纵深（P2-17）：等级钳制到 [1, ruleset.formulas.levelCap]，不信任上游校验
      const cap = levelCapOf(state);
      const toLevel = Math.floor(Number(p.toLevel));
      const fromLevel = Number(p.fromLevel) || c.level;
      const validToLevel = Number.isFinite(toLevel) ? Math.min(cap, Math.max(1, toLevel)) : c.level;
      if (validToLevel > fromLevel) {
        c.unspentAttributePoints = (c.unspentAttributePoints ?? 0) + 3 * (validToLevel - fromLevel);
        c.unspentTalentPoints = (c.unspentTalentPoints ?? 0) + 1 * (validToLevel - fromLevel);
      }
      c.level = validToLevel;
      recalc(state, c);
      c.hp = c.maxHp;
      return true;
    }
    case "TALENT_ALLOCATED": {
      const c = requireCharacter(state, String(p.characterId));
      const talentId = String(p.talentId);
      if (!c.talents) c.talents = [];
      if (!c.talents.includes(talentId)) {
        c.talents.push(talentId);
        c.unspentTalentPoints = Math.max(0, (c.unspentTalentPoints ?? 0) - 1);
      }
      recalc(state, c);
      return true;
    }
    case "ATTRIBUTE_POINTS_ALLOCATED": {
      const c = requireCharacter(state, String(p.characterId));
      const allocations = (p.allocations ?? {}) as Record<string, number>;
      let totalSpent = 0;
      for (const [attr, delta] of Object.entries(allocations)) {
        const numDelta = Number(delta);
        if (Number.isFinite(numDelta) && numDelta > 0) {
          c.baseAttributes[attr] = (c.baseAttributes[attr] ?? 0) + numDelta;
          totalSpent += numDelta;
        }
      }
      if (c.unspentAttributePoints !== undefined) {
        c.unspentAttributePoints = Math.max(0, c.unspentAttributePoints - totalSpent);
      }
      recalc(state, c);
      return true;
    }
    case "NPC_OPINION_SHIFTED": {
      const fromNpc = state.characters.get(String(p.fromNpcId));
      const toTargetId = String(p.toTargetId);
      if (fromNpc) {
        const rel = fromNpc.relationships[toTargetId] ?? {
          dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
          favorability: 0,
          updatedAt: state.worldTime,
          sourceEventIds: [],
        };
        const delta = Number(p.delta ?? 0);
        rel.dimensions.trust = Math.max(-100, Math.min(100, rel.dimensions.trust + delta));
        rel.favorability = Math.max(-100, Math.min(100, (rel.favorability ?? 0) + delta));
        rel.updatedAt = state.worldTime;
        if (!rel.sourceEventIds.includes(event.id)) {
          rel.sourceEventIds.push(event.id);
        }
        fromNpc.relationships[toTargetId] = rel;
      }
      return true;
    }
    case "NPC_LEARNED_FACT": {
      const c = requireCharacter(state, String(p.npcId));
      const factId = String(p.factId);
      const sourceEventId = String(p.sourceEventId ?? "");
      // 防御纵深（P2-7）：无来源的知识不得入库（知识必须可追溯到事件）
      if (!sourceEventId) {
        console.warn(`[worldloom] 忽略无来源事件的知识注入：${c.name} ← ${factId}`);
        return true;
      }
      if (!c.knowledge.some((k) => k.factId === factId)) {
        c.knowledge.push({
          factId,
          sourceEventId: String(p.sourceEventId),
          knowledgeKind: (p.knowledgeKind as "certain" | "belief" | "rumor" | "speculation") ?? "certain",
          learnedAt: state.worldTime,
        });
      }
      return true;
    }
    case "RELATION_CHANGED": {
      // P0 NaN 防御：非有限数的 delta 直接跳过事件，杜绝关系维度 NaN 永久污染
      if (!isFiniteNumber(Number(p.delta))) return true;
      const c = requireCharacter(state, String(p.subjectId));
      const targetId = String(p.targetId);
      const dimension = String(p.dimension) as "trust" | "hostility" | "respect" | "affection";
      const rel = c.relationships[targetId] ?? {
        dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
        updatedAt: state.worldTime,
        sourceEventIds: [],
      };
      rel.dimensions[dimension] = clamp(rel.dimensions[dimension] + Number(p.delta), -100, 100);
      rel.updatedAt = state.worldTime;
      rel.sourceEventIds.push(event.id);
      if (rel.sourceEventIds.length > 50) {
        rel.sourceEventIds = rel.sourceEventIds.slice(-50);
      }
      c.relationships[targetId] = rel;
      return true;
    }
    case "FAVORABILITY_CHANGED": {
      // P0 NaN 防御：非有限数的 delta 直接跳过事件
      if (!isFiniteNumber(Number(p.delta))) return true;
      // 好感度（NPC → 玩家）：subjectId = 持有关系的 NPC，targetId = 玩家，
      // 写入 npc.relationships[playerId].favorability（旧存档缺字段按 0 起累加）。
      // clampFavorability 保证 -100..100 与整数化；valueAfter 仅作对账参考——
      // 若与归约结果不一致不报错，以归约结果（clamp 后的实际值）为准。
      const c = requireCharacter(state, String(p.subjectId));
      const targetId = String(p.targetId);
      const rel: RelationshipState = c.relationships[targetId] ?? {
        dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
        updatedAt: state.worldTime,
        sourceEventIds: [],
      };
      rel.favorability = clampFavorability((rel.favorability ?? 0) + Number(p.delta));
      rel.updatedAt = state.worldTime;
      rel.sourceEventIds.push(event.id);
      if (rel.sourceEventIds.length > 50) {
        rel.sourceEventIds = rel.sourceEventIds.slice(-50);
      }
      c.relationships[targetId] = rel;
      return true;
    }
    default:
      return false;
  }
}

