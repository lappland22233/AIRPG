/**
 * 角色工厂：创建玩家/NPC 的初始权威状态。
 */

import { uuid } from "@/db/uuid";
import type { CharacterState, WorldDefinition } from "@/types";
import { computeDerivedStats, computeFinalAttributes } from "./attribute-calculator";
import { grantInitialItems } from "./inventory-engine";

function initialPlayerSkills(world: WorldDefinition): CharacterState["skills"] {
  const seen = new Set<string>();
  return (world.initialSkills ?? []).map((entry) => {
    const definition = world.skills.find((skill) => skill.id === entry.skillId);
    if (seen.has(entry.skillId) || !definition || !Number.isInteger(entry.level) || entry.level < 1 || entry.level > definition.maxLevel) {
      throw new Error("作者初始技能配置非法或重复");
    }
    seen.add(entry.skillId);
    return { skillId: entry.skillId, level: entry.level };
  });
}

export interface PlayerOptions {
  name: string;
  classId?: string;
  raceId?: string;
  startLocationId?: string;
  startingGold?: number;
  startingItems?: Array<{ itemId: string; quantity: number }>;
  avatar?: string;
}

export function createPlayerCharacter(world: WorldDefinition, options: PlayerOptions): CharacterState {
  const defs = world.attributeDefinitions;
  const race = world.races.find((r) => r.id === options.raceId);
  const baseAttributes: Record<string, number> = {};
  for (const def of defs) {
    baseAttributes[def.id] = def.defaultValue + (race?.attributeModifiers[def.id] ?? 0);
  }
  const finalAttributes = computeFinalAttributes(baseAttributes, {}, {}, defs);
  const derived = computeDerivedStats(finalAttributes, world.ruleset, { attack: 0, defense: 0 });
  const startLocation =
    options.startLocationId ?? world.locations.find((l) => l.discoveredByDefault)?.id ?? world.locations[0]?.id ?? "";
  const currencyId = world.currencies[0]?.id ?? "gold";

  const character: CharacterState = {
    id: uuid(),
    worldId: world.id,
    timelineId: "",
    kind: "player",
    name: options.name,
    description: options.avatar ? "" : "玩家角色",
    avatar: options.avatar,
    classId: options.classId,
    raceId: options.raceId,
    level: 1,
    experience: 0,
    baseAttributes,
    equipmentBonuses: {},
    temporaryBonuses: {},
    finalAttributes,
    hp: derived.maxHp,
    maxHp: derived.maxHp,
    mp: derived.maxMp,
    maxMp: derived.maxMp,
    stamina: derived.maxStamina,
    maxStamina: derived.maxStamina,
    skills: initialPlayerSkills(world),
    actionCount: 0,
    equipment: {},
    inventory: [],
    statusEffects: [],
    currencies: options.startingGold ? { [currencyId]: options.startingGold } : {},
    factionReputations: {},
    relationships: {},
    knowledge: [],
    locationId: startLocation,
    actionState: "idle",
    alive: true,
    updatedAt: Date.now(),
  };
  if (options.startingItems?.length) grantInitialItems(character, options.startingItems, world);
  return character;
}

export interface NpcOptions {
  /** 显式指定角色 ID（世界名册用稳定 ID，便于任务引用）；缺省随机生成 */
  id?: string;
  name: string;
  locationId: string;
  description?: string;
  factionId?: string;
  level?: number;
  attributeBonus?: Record<string, number>;
  dialogueHints?: string[];
  /** 个性提示词（进提示词的角色人格描述） */
  personality?: string;
  /**
   * 初始关系：开局时写入该角色对 `towardsId`（通常是玩家）的四维与好感度。
   * 走角色快照（CHARACTER_SPAWNED 载荷）落地，因此不需要额外的关系事件、也不受单条关系变动上限约束。
   */
  initialRelationship?: {
    towardsId: string;
    trust?: number;
    hostility?: number;
    respect?: number;
    affection?: number;
    favorability?: number;
  };
}

export function createNpcCharacter(world: WorldDefinition, timelineId: string, options: NpcOptions): CharacterState {
  const defs = world.attributeDefinitions;
  const baseAttributes: Record<string, number> = {};
  for (const def of defs) {
    baseAttributes[def.id] = def.defaultValue + (options.attributeBonus?.[def.id] ?? 0);
  }
  const finalAttributes = computeFinalAttributes(baseAttributes, {}, {}, defs);
  const derived = computeDerivedStats(finalAttributes, world.ruleset, { attack: 0, defense: 0 });
  const character: CharacterState = {
    id: options.id ?? uuid(),
    worldId: world.id,
    timelineId,
    kind: "npc",
    name: options.name,
    description: options.description ?? "",
    personality: options.personality,
    dialogueHints: options.dialogueHints?.length ? [...options.dialogueHints] : undefined,
    level: options.level ?? 1,
    experience: 0,
    baseAttributes,
    equipmentBonuses: {},
    temporaryBonuses: {},
    finalAttributes,
    hp: derived.maxHp,
    maxHp: derived.maxHp,
    mp: derived.maxMp,
    maxMp: derived.maxMp,
    stamina: derived.maxStamina,
    maxStamina: derived.maxStamina,
    skills: [],
    actionCount: 0,
    equipment: {},
    inventory: [],
    statusEffects: [],
    currencies: {},
    factionReputations: options.factionId ? { [options.factionId]: 50 } : {},
    relationships: {},
    knowledge: [],
    locationId: options.locationId,
    actionState: "idle",
    alive: true,
    updatedAt: Date.now(),
  };
  // 初始关系（四维 + 好感度）：随角色快照落地，重放一致
  const rel = options.initialRelationship;
  if (rel) {
    const clampDim = (value: number | undefined): number =>
      Math.max(-100, Math.min(100, Math.trunc(value ?? 0)));
    character.relationships[rel.towardsId] = {
      dimensions: {
        trust: clampDim(rel.trust),
        hostility: clampDim(rel.hostility),
        respect: clampDim(rel.respect),
        affection: clampDim(rel.affection),
      },
      favorability: clampDim(rel.favorability),
      updatedAt: Date.now(),
      sourceEventIds: [],
    };
  }
  return character;
}
