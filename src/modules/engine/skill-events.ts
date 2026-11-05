/** 技能及本人行动时钟的事件契约、纯归约。 */
import type { CharacterState, GameEvent, JsonSchema, ProposedEvent, StatusEffectInstance } from "@/types";
import type { GameState } from "./game-state";
import type { EventTypeDefinition } from "./event-catalog";
import { recalculateCharacter } from "./attribute-calculator";

const str: JsonSchema = { type: "string", minLength: 1 };
const count: JsonSchema = { type: "integer", minimum: 0 };
const object = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema => ({
  type: "object", properties, required, additionalProperties: false,
});
const definition = (type: string, description: string, payloadSchema: JsonSchema): EventTypeDefinition => ({
  type, description, payloadSchema, importance: "B", defaultTier: "restricted",
});

export const SKILL_EVENT_TYPES: EventTypeDefinition[] = [
  definition("SKILL_LEARNED", "学会作者指定的技能", object({ characterId: str, skillId: str, level: { type: "integer", minimum: 1 } }, ["characterId", "skillId", "level"])),
  definition("SKILL_TRAINED", "学习或提升作者允许自由训练的技能", object({ characterId: str, skillId: str, level: { type: "integer", minimum: 1 } }, ["characterId", "skillId", "level"])),
  definition("SKILL_USED", "施放技能并记录本人行动冷却", object({ characterId: str, skillId: str, cooldownUntilAction: count }, ["characterId", "skillId", "cooldownUntilAction"])),
  definition("RESOURCE_CONSUMED", "消耗技能魔力或体力", object({ characterId: str, resource: { type: "string", enum: ["mp", "stamina"] }, amount: count }, ["characterId", "resource", "amount"])),
  definition("CHARACTER_ACTION_COMPLETED", "推进本人行动时钟和有限状态持续时间", object({ characterId: str }, ["characterId"])),
];

/** 替换目录中旧有状态事件的 schema；原始字段全部兼容。 */
export const SKILL_STATUS_EVENT_TYPES: EventTypeDefinition[] = [
  {
    type: "STATUS_EFFECT_ADDED", description: "获得或刷新状态效果", importance: "B", defaultTier: "auto",
    payloadSchema: object({ characterId: str, effectId: str, remainingTurns: count,
      attributeBonuses: { type: "array", items: object({ attribute: str, amount: { type: "number" } }, ["attribute", "amount"]) },
      skipNextActionTick: { type: "boolean" },
      magnitude: { type: "number" },
    }, ["characterId", "effectId"]),
  },
  {
    type: "STATUS_EFFECT_REMOVED", description: "移除状态效果", importance: "B", defaultTier: "auto",
    payloadSchema: object({ characterId: str, effectId: str }, ["characterId", "effectId"]),
  },
];

export function characterActionCompletedEvent(characterId: string): ProposedEvent {
  return { type: "CHARACTER_ACTION_COMPLETED", actorId: characterId, payload: { characterId }, reason: "完成一次本人行动", importance: "C" };
}

function bonuses(effects: StatusEffectInstance[]): Record<string, number> {
  const result: Record<string, number> = {};
  for (const effect of effects) for (const bonus of effect.attributeBonuses ?? []) {
    result[bonus.attribute] = (result[bonus.attribute] ?? 0) + bonus.amount;
  }
  return result;
}

function refreshAttributes(state: GameState, character: CharacterState, previous: StatusEffectInstance[]): void {
  const before = bonuses(previous);
  const after = bonuses(character.statusEffects);
  // 保留旧存档或插件写入的独立临时加成，只撤销／添加本次状态来源的差额。
  for (const attribute of new Set([...Object.keys(before), ...Object.keys(after)])) {
    character.temporaryBonuses[attribute] = (character.temporaryBonuses[attribute] ?? 0) - (before[attribute] ?? 0) + (after[attribute] ?? 0);
  }
  Object.assign(
    character,
    recalculateCharacter(
      character,
      state.world.attributeDefinitions,
      state.world.ruleset,
      state.itemInstances,
      new Map(state.world.items.map((item) => [item.id, item])),
      state.world.skills,
    ),
  );
}

/** 由核心归约器在其 switch 之前调用；不产生新事件或外部副作用。 */
export function applySkillEvent(state: GameState, event: GameEvent): boolean {
  if (!["SKILL_LEARNED", "SKILL_TRAINED", "SKILL_USED", "RESOURCE_CONSUMED", "CHARACTER_ACTION_COMPLETED", "STATUS_EFFECT_ADDED", "STATUS_EFFECT_REMOVED"].includes(event.type)) return false;
  const p = event.payload;
  const character = state.characters.get(String(p.characterId));
  if (!character) throw new Error(`技能事件角色不存在：${String(p.characterId)}`);
  if (event.type === "SKILL_LEARNED") {
    const skill = state.world.skills.find((entry) => entry.id === p.skillId);
    const level = Number(p.level);
    if (!skill || !Number.isInteger(level) || level < 1 || level > skill.maxLevel) throw new Error("学习技能定义或等级非法");
    if (!character.skills.some((entry) => entry.skillId === skill.id)) character.skills.push({ skillId: skill.id, level });
    refreshAttributes(state, character, character.statusEffects);
  } else if (event.type === "SKILL_TRAINED") {
    const definition = state.world.skills.find((entry) => entry.id === p.skillId);
    const learned = character.skills.find((entry) => entry.skillId === p.skillId);
    const level = Number(p.level);
    if (!definition || !Number.isInteger(level) || level !== (learned?.level ?? 0) + 1 || level > definition.maxLevel) throw new Error("技能训练条件或等级非法");
    if (learned) learned.level = level;
    else character.skills.push({ skillId: definition.id, level });
    refreshAttributes(state, character, character.statusEffects);
  } else if (event.type === "SKILL_USED") {
    const learned = character.skills.find((entry) => entry.skillId === p.skillId);
    const until = Number(p.cooldownUntilAction);
    if (!learned || !Number.isSafeInteger(until) || until < 0) throw new Error("施法技能或冷却非法");
    learned.cooldownUntilAction = until;
  } else if (event.type === "RESOURCE_CONSUMED") {
    const resource = p.resource;
    const amount = Number(p.amount);
    if ((resource !== "mp" && resource !== "stamina") || !Number.isSafeInteger(amount) || amount < 0 || character[resource] < amount) throw new Error("技能资源消耗非法或资源不足");
    character[resource] -= amount;
  } else {
    const previous = character.statusEffects;
    if (event.type === "STATUS_EFFECT_ADDED") {
      const effectId = String(p.effectId);
      const next: StatusEffectInstance = { effectId, sourceEventId: event.id };
      if (p.remainingTurns !== undefined) next.remainingTurns = Number(p.remainingTurns);
      if (p.magnitude !== undefined) next.magnitude = Number(p.magnitude);
      if (Array.isArray(p.attributeBonuses)) next.attributeBonuses = p.attributeBonuses.map((bonus) => ({ ...(bonus as { attribute: string; amount: number }) }));
      if (p.skipNextActionTick === true) next.skipNextActionTick = true;
      character.statusEffects = [...previous.filter((effect) => effect.effectId !== effectId), next];
    } else if (event.type === "STATUS_EFFECT_REMOVED") {
      character.statusEffects = previous.filter((effect) => effect.effectId !== String(p.effectId));
    } else {
      // 旧版本按玩家 turnCount 记录冷却。首次本人行动将剩余值转换，
      // 此后使用本人时钟，避免战斗中 turnCount 不变造成永久冷却。
      for (const skill of character.skills) {
        if (skill.cooldownUntilAction === undefined && skill.cooldownUntilTurn !== undefined) {
          skill.cooldownUntilAction = (character.actionCount ?? 0) + Math.max(0, skill.cooldownUntilTurn - state.turnCount);
        }
      }
      character.actionCount = (character.actionCount ?? 0) + 1;
      character.statusEffects = previous.flatMap((effect) => {
        if (effect.skipNextActionTick) {
          const { skipNextActionTick: _skip, ...kept } = effect;
          return [kept];
        }
        // 历史 0／缺省持续时间不重新解释为到期，保持可读。
        if (effect.remainingTurns === undefined || effect.remainingTurns <= 0) return [effect];
        return effect.remainingTurns > 1 ? [{ ...effect, remainingTurns: effect.remainingTurns - 1 }] : [];
      });
    }
    refreshAttributes(state, character, previous);
  }
  return true;
}
