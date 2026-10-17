/**
 * 角色工厂：创建玩家/NPC 的初始权威状态。
 */

import { uuid } from "@/db/uuid";
import type { CharacterState, WorldDefinition } from "@/types";
import { computeDerivedStats, computeFinalAttributes } from "./attribute-calculator";
import { grantInitialItems } from "./inventory-engine";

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
    skills: [],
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
  if (options.startingItems?.length) grantInitialItems(character, options.startingItems);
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
  void options.dialogueHints;
  return character;
}
