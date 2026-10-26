/**
 * 世界 Schema：默认值工厂。所有默认数值集中在此，便于规则审计。
 */

import { uuid } from "@/db/uuid";
import type {
  AttributeDefinition,
  ContextBudget,
  MemoryConfig,
  NarrativeConfig,
  WeeklyQuestRules,
  WorldDefinition,
  WorldRuleset,
} from "@/types/world";

// Memory preset fields are additive and normalized on read, so existing world documents remain schema v1 compatible.
export const WORLD_SCHEMA_VERSION = 1;

/** 六项主属性（世界创建者可增删改） */
export const DEFAULT_ATTRIBUTES: AttributeDefinition[] = [
  { id: "strength", name: "力量", abbreviation: "STR", min: 1, max: 100, defaultValue: 10, description: "物理攻击与负重能力", isPrimary: true },
  { id: "agility", name: "敏捷", abbreviation: "AGI", min: 1, max: 100, defaultValue: 10, description: "命中、闪避与行动顺序", isPrimary: true },
  { id: "constitution", name: "体质", abbreviation: "CON", min: 1, max: 100, defaultValue: 10, description: "生命上限与防御", isPrimary: true },
  { id: "intelligence", name: "智力", abbreviation: "INT", min: 1, max: 100, defaultValue: 10, description: "魔力上限与知识推理", isPrimary: true },
  { id: "perception", name: "感知", abbreviation: "PER", min: 1, max: 100, defaultValue: 10, description: "察觉细节与线索", isPrimary: true },
  { id: "charisma", name: "魅力", abbreviation: "CHA", min: 1, max: 100, defaultValue: 10, description: "交涉、欺瞒与影响力", isPrimary: true },
];

/** 周任务默认规则 */
export function createDefaultWeeklyQuestRules(): WeeklyQuestRules {
  return {
    enabled: true,
    periodDays: 7,
    questsPerWeek: 3,
    autoDeriveWhenPoolEmpty: true,
    derivedEndingInfluence: true,
  };
}

/** 默认公式（提示词 4.7 节固定默认值） */
export function createDefaultRuleset(): WorldRuleset {
  const now = Date.now();
  return {
    version: 1,
    effectiveFrom: now,
    createdAt: now,
    changedBy: "world_creator",
    changeNote: "初始规则集",
    formulas: {
      maxHp: "50 + 5 * constitution",
      maxMp: "20 + 3 * intelligence",
      maxStamina: "50 + 2 * constitution",
      attack: "2 * strength + equipmentAttack",
      defense: "constitution + equipmentDefense",
      hitChance: "clamp(80 + 0.5 * (attackerAgility - defenderAgility), 20, 98)",
      damage: "max(1, floor(attack * skillMultiplier - defense * 0.5))",
      critChance: 0.05,
      critMultiplier: 1.5,
      expRequired: "100 * level^2",
      levelCap: 100,
    },
    combat: {
      turnOrder: "speed",
      actionPointsPerTurn: 1,
      allowRetreat: true,
      allowSurrender: true,
      deathEnabled: true,
      lootRules: "prompt",
    },
    time: {
      startWorldTime: 0,
      minutesPerTurnBase: 10,
      dayNightCycle: true,
      scheduledEvents: [],
      weekly: createDefaultWeeklyQuestRules(),
    },
    inventory: {
      weightLimitEnabled: false,
      baseCarryWeight: 50,
      stackableByDefault: true,
      tradeAtomicityRequired: true,
    },
    memoryRetention: {
      sLevelNeverDrop: true,
      summaryTriggerTurns: 50,
      compressionEnabled: true,
      retentionWeights: {
        relevance: 0.3,
        importance: 0.25,
        recency: 0.2,
        causalRelevance: 0.15,
        entityMatch: 0.1,
      },
    },
    eventLegality: {
      aiMayProposeHiddenEvents: true,
      aiMayProposeIrreversibleEvents: false,
      maxAiProposedEventsPerTurn: 8,
    },
    endingConditions: [],
    endingSelection: "influence_weighted",
  };
}

export function createDefaultContextBudget(): ContextBudget {
  return {
    maxContextTokens: 32000,
    fixedPrefixRatio: 0.2,
    stateSceneRatio: 0.15,
    recentRatio: 0.25,
    memoryRatio: 0.3,
    outputReserveRatio: 0.1,
  };
}

export function createDefaultMemoryConfig(): MemoryConfig {
  return {
    contextBudget: createDefaultContextBudget(),
    summaryIntervalTurns: 50,
    retrievalTopK: 12,
    maintenanceSensitivity: "medium",
    contextLength: "medium",
    errorCorrectionMode: "reflection",
    promptCorrections: [],
  };
}

export function createDefaultNarrativeConfig(): NarrativeConfig {
  return {
    language: "zh-CN",
    descriptionLength: "medium",
    dialogueRatio: 0.45,
    pacing: "balanced",
    conflictIntensity: "medium",
    npcProactivity: 0.5,
    explorationFreedom: 0.6,
    relationshipPace: 0.5,
    freshness: 0.6,
    repetitionSensitivity: "medium",
    allowHiddenEvents: true,
    allowIrreversibleEvents: false,
    npcAgency: { enabled: false, maxNpcActorsPerTurn: 2 },
  };
}

/** 创建空世界（自由创建入口） */
export function createEmptyWorld(name = "未命名世界"): WorldDefinition {
  const now = Date.now();
  return {
    id: uuid(),
    name,
    description: "",
    era: "",
    geography: "",
    socialStructure: "",
    style: "fantasy",
    lore: { history: [], naturalLaws: [], techLevel: "", supernaturalRules: [] },
    ruleset: createDefaultRuleset(),
    attributeDefinitions: DEFAULT_ATTRIBUTES.map((a) => ({ ...a })),
    skills: [],
    classes: [],
    races: [],
    locations: [],
    connections: [],
    factions: [],
    items: [],
    currencies: [{ id: uuid(), name: "金币", symbol: "G", exchangeRateToBase: 1 }],
    quests: [],
    endings: [],
    npcs: [],
    intro: { openingNarration: "", tutorialSteps: [] },
    narrativeConfig: createDefaultNarrativeConfig(),
    memoryConfig: createDefaultMemoryConfig(),
    createdAt: now,
    updatedAt: now,
    schemaVersion: WORLD_SCHEMA_VERSION,
  };
}
