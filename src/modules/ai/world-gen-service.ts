/**
 * 世界内容生成（AI 辅助创作）：按作者填写的世界观文本，生成**地点**与**NPC 名册**。
 *
 * 与叙事生成的区别：这里不涉及 GameState/回合管道，是一次性的「结构化创作」调用
 * （直接走 provider 适配器 + managedChat），结果交给作者在世界编辑器里审阅后再保存。
 *
 * 诚实约定：
 * - AI 输出一律**本地校验后再采用**：id 唯一性与格式、名称/描述长度、类型白名单、危险度范围、
 *   连接必须指向已有或本次已接受的地点（否则丢弃并给出原因）、NPC 必须落在已有地点上；
 * - 生成调用同样写请求日志（`turnId: "world-gen"`），因此 token 消耗会出现在用量面板里；
 * - 失败信息经 `toAiError` 白名单化，不回显供应商原文。
 */

import type { AiConfig, TokenUsage } from "@/types/ai";
import type {
  AttributeDefinition,
  LocationConnection,
  LocationDefinition,
  NpcDefinition,
  ObjectiveDefinition,
  QuestDefinition,
  QuestStageDefinition,
  EndingConditionRule,
  EndingDefinition,
  ItemDefinition,
  RuleCondition,
  RuleEffect,
  SkillDefinition,
  SkillEffect,
  WeeklyQuestTemplate,
  WorldDefinition,
  WorldLore,
  WorldStory,
} from "@/types";
import { DEFAULT_ATTRIBUTES } from "@/modules/world/world-schema";
import { maxOutputTokensForTask, modelNameForTask, reasoningEffortForTask, requireAiConfigForWorld } from "./ai-config-resolver";
import { createAdapter } from "./providers/adapter-registry";
import { managedChat } from "./request-manager";
import { cacheParamsFor } from "./cache-manager";
import { resolveApiKey } from "./secure-config";
import { parseJsonPayload } from "./output-schema";
import { applyPromptVariants } from "./prompts/shared";
import { toAiError } from "./error-classifier";
import { enforceRequestLogStorageLimit, writeRequestLog } from "./request-log";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";

/** 生成调用的日志标记（用量面板里可按 promptVersion 区分世界生成与叙事生成） */
export const WORLD_GEN_PROMPT_VERSION = "world-gen-v3";
export const WORLD_GEN_TURN_ID = "world-gen";

const LOCATION_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const LOCATION_TYPES: ReadonlySet<string> = new Set(["town", "wilderness", "dungeon", "interior", "special"]);
const MAX_LOCATION_NAME_LENGTH = 30;
const MAX_LOCATION_DESCRIPTION_LENGTH = 400;
const MAX_TRAVEL_MINUTES = 1440;
const MAX_NPC_NAME_LENGTH = 20;
const MAX_NPC_DESCRIPTION_LENGTH = 200;
/** 个性提示词长度上限（与世界校验和提示词截断同一口径） */
const MAX_PERSONALITY_LENGTH = 200;

export const DEFAULT_LOCATION_COUNT = 5;
export const MAX_LOCATION_COUNT = 12;
export const DEFAULT_NPC_COUNT = 6;
export const MAX_NPC_COUNT = 16;

/** 世界骨架字段上限（防止 AI 返回超长文本把编辑器和提示词撑爆） */
const MAX_WORLD_NAME_LENGTH = 40;
const MAX_WORLD_DESCRIPTION_LENGTH = 600;
const MAX_ERA_LENGTH = 60;
const MAX_GEOGRAPHY_LENGTH = 300;
const MAX_SOCIAL_LENGTH = 300;
const MAX_TECH_LENGTH = 200;
const MAX_LORE_ITEMS = 6;
const MAX_LORE_ITEM_LENGTH = 200;
const MAX_ATTRIBUTE_COUNT = 8;
const MAX_ATTRIBUTE_NAME_LENGTH = 20;
const MAX_ATTRIBUTE_DESCRIPTION_LENGTH = 120;
const ATTRIBUTE_VALUE_MIN = 0;
const ATTRIBUTE_VALUE_MAX = 1000;
const WORLD_STYLES: ReadonlySet<string> = new Set([
  "fantasy",
  "sci_fi",
  "modern",
  "post_apocalyptic",
  "mystery",
  "cthulhu",
  "custom",
]);

const MAX_QUEST_TITLE_LENGTH = 40;
const MAX_QUEST_DESCRIPTION_LENGTH = 300;
const MAX_OBJECTIVE_DESCRIPTION_LENGTH = 60;
const MAX_OBJECTIVES_PER_QUEST = 6;
const MAX_QUEST_EXPERIENCE = 500;
const MAX_QUEST_GOLD = 300;

export const DEFAULT_QUEST_COUNT = 3;
export const MAX_QUEST_COUNT = 6;

export const DEFAULT_ITEM_COUNT = 4;
export const MAX_ITEM_COUNT = 10;
export const DEFAULT_SKILL_COUNT = 3;
export const MAX_SKILL_COUNT = 8;
export const DEFAULT_WEEKLY_QUEST_COUNT = 3;
export const MAX_WEEKLY_QUEST_COUNT = 6;

const MAX_ITEM_NAME_LENGTH = 30;
const MAX_ITEM_DESCRIPTION_LENGTH = 200;
const MAX_SKILL_NAME_LENGTH = 30;
const MAX_SKILL_DESCRIPTION_LENGTH = 200;
const MAX_ENDING_NAME_LENGTH = 40;
const MAX_ENDING_DESCRIPTION_LENGTH = 300;

/**
 * 物品/技能/任务/结局的枚举与数值范围（B5）：提示词与本地校验共用同一来源，
 * 避免「提示词告诉模型 A 范围、校验却按 B 范围裁剪」的静默不一致。
 */
const ITEM_CATEGORIES = ["weapon", "armor", "accessory", "consumable", "material", "quest", "misc"] as const;
const ITEM_RARITIES = ["common", "uncommon", "rare", "epic", "legendary", "unique"] as const;
const ITEM_EQUIP_SLOTS = ["main_hand", "off_hand", "head", "body", "legs", "feet", "accessory"] as const;
const EQUIPMENT_BONUS_MIN = 1;
const EQUIPMENT_BONUS_MAX = 50;
const ITEM_BUY_PRICE_MIN = 1;
const ITEM_BUY_PRICE_MAX = 1000;
const SKILL_TARGETS = ["self", "ally", "enemy", "any"] as const;
const SKILL_COST_MIN = 0;
const SKILL_COST_MAX = 100;
const SKILL_COOLDOWN_MIN = 0;
const SKILL_COOLDOWN_MAX = 10;
const OBJECTIVE_TYPES = ["reach", "talk", "collect", "kill"] as const;
const MAX_STAGES_PER_QUEST = 6;
const OBJECTIVE_REQUIRED_MIN = 1;
const OBJECTIVE_REQUIRED_MAX = 99;
const MAX_WEEKLY_OBJECTIVE_REQUIRED = 10;
const MIN_ENDINGS = 2;
const MAX_ENDINGS = 4;

export interface GeneratedItems {
  items: ItemDefinition[];
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

export interface GeneratedSkills {
  skills: SkillDefinition[];
  initialSkills: Array<{ skillId: string; level: number }>;
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

export interface GeneratedEndings {
  endings: EndingDefinition[];
  endingConditions: EndingConditionRule[];
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

export interface GeneratedWeeklyQuests {
  weeklyQuests: WeeklyQuestTemplate[];
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

/** 创作任务用固定温度：偏低以保证结构稳定，上限 1 */
const GENERATION_TEMPERATURE = 0.8;

export interface GeneratedLocations {
  locations: LocationDefinition[];
  connections: LocationConnection[];
  /** 被丢弃的条目及原因（逐条展示给作者） */
  dropped: string[];
  /** 规范化处理说明（例如「已把第一个地点设为默认发现」） */
  notes: string[];
  usage?: TokenUsage;
}

export interface GeneratedNpcs {
  npcs: NpcDefinition[];
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

/** 解析可用的 AI 配置：与运行时同一套口径（世界专属 → 全局 → 任意 + 密钥可用性检查） */
export async function resolveGenerationConfig(worldId?: string): Promise<AiConfig> {
  return requireAiConfigForWorld(worldId);
}

function clampCount(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value as number)));
}

/** 世界观摘要（两个提示词共用）：只取与创作相关的字段，控制上下文长度 */
function worldBrief(world: WorldDefinition): string {
  const lore = world.lore;
  const lines = [
    `名称：${world.name || "（未命名）"}`,
    `简介：${world.description || "（作者未填写）"}`,
    `时代：${world.era || "（未填写）"}`,
    `地理：${world.geography || "（未填写）"}`,
    `社会结构：${world.socialStructure || "（未填写）"}`,
    `历史：${lore.history.filter(Boolean).join("；") || "（未填写）"}`,
    `科技水平：${lore.techLevel || "（未填写）"}`,
    `自然法则：${lore.naturalLaws.filter(Boolean).join("；") || "（未填写）"}`,
    `超自然规则：${lore.supernaturalRules.filter(Boolean).join("；") || "（未填写）"}`,
    `玩家属性：${world.attributeDefinitions.map((attribute) => `${attribute.name} ${attribute.min}~${attribute.max}（初始 ${attribute.defaultValue}）`).join("；") || "（未设置）"}`,
    world.story ? `剧情骨架（维持局势与事实，不替玩家决定）：${JSON.stringify(world.story)}` : "",
  ];
  if (world.factions.length > 0) {
    lines.push(`阵营：${world.factions.map((f) => `${f.name}(${f.id})`).join("、")}`);
  }
  return lines.join("\n");
}

function locationBrief(world: WorldDefinition): string {
  if (world.locations.length === 0) return "（暂无地点——请生成一个可作为开局起点的地点，它不需要连接起点）";
  return world.locations
    .slice(0, 40)
    .map((l) => `- ${l.id} | ${l.name} | ${l.type} | 危险度 ${l.dangerLevel}`)
    .join("\n");
}

export function buildLocationPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const rootRequired = world.locations.length === 0;
  return {
    system: "你是资深 TRPG 世界设定师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      "【已有地点】（格式：id | 名称 | 类型 | 危险度）",
      locationBrief(world),
      "",
      `【任务】请生成 ${count} 个新地点，要求：`,
      "1. id 必须唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 loc- 前缀，用英文或拼音，不要中文）；",
      `2. name 为中文或设定语言，不超过 ${MAX_LOCATION_NAME_LENGTH} 字；description 不超过 ${MAX_LOCATION_DESCRIPTION_LENGTH} 字，写清可见特征、氛围与可互动的要素；`,
      "3. type 只能取 town / wilderness / dungeon / interior / special；dangerLevel 为 0-10 的整数；",
      rootRequired
        ? "4. 本次生成的地点里**第一个**不要填 connectFromId（它是开局起点，discoveredByDefault 设为 true），其余地点必须连接到已有或本次生成的地点；"
        : "4. 每个地点都要填 connectFromId：它必须等于【已有地点】里的某个 id，或本次生成的其它地点 id（不能指向自身），并给出 travelMinutes（1-1440 整数）；",
      "5. 至少 1 个地点 discoveredByDefault 设为 true（作为开局起点）；其余一般为 false；",
      "6. 地点之间要形成可达网络，不要产生孤立地点；",
      "7. 严格贴合世界设定（时代、地理、社会结构、科技水平、生物变异等）；设定明确不存在的元素（例如「魔法不存在」）绝不能出现。",
      "",
      "【输出格式】只输出：",
      rootRequired
        ? '{"locations":[{"id":"loc-root","name":"…","description":"…","type":"town","dangerLevel":3,"discoveredByDefault":true}]}'
        : '{"locations":[{"id":"loc-xxx","name":"…","description":"…","type":"town","dangerLevel":3,"discoveredByDefault":false,"connectFromId":"loc-yyy","travelMinutes":20}]}',
    ].join("\n"),
  };
}

export function buildNpcPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const factionBrief = world.factions.length > 0
    ? world.factions.map((f) => `- ${f.id} | ${f.name}`).join("\n")
    : "（无阵营，factionId 一律省略）";
  const existingNpcs = (world.npcs ?? []).map((n) => n.name).filter(Boolean);
  return {
    system: "你是资深 TRPG 角色设计师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      "【已有地点】（LocationId 只能取这里的 id）",
      locationBrief(world),
      existingNpcs.length > 0 ? `\n【已有角色】${existingNpcs.join("、")}（不要重复）` : "",
      "",
      `【任务】请生成 ${count} 个 NPC，要求：`,
      "1. id 唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 npc- 前缀，用英文或拼音）；",
      `2. name 不超过 ${MAX_NPC_NAME_LENGTH} 字；description 不超过 ${MAX_NPC_DESCRIPTION_LENGTH} 字，写清身份、性格、当前处境与对玩家的初始态度；`,
      "3. locationId 必须是【已有地点】里的 id；level 为 1-10 的整数；",
      "4. factionId 只能取【阵营】里的 id，没有合适阵营就省略该字段；",
      "5. 至少 1 个 NPC 是「线索 / 委托提供者」（能给出目标或任务方向），确保剧情可以推进；",
      `6. personality：每个 NPC 一句个性提示词（≤${MAX_PERSONALITY_LENGTH} 字，写给模型看：说话风格、价值观、忌讳、习惯），用于长篇叙事中保持人格一致；`,
      "7. initialRelationship：对玩家的初始关系，给出 trust/hostility/respect/favorability（-100..100，陌生人全 0；同行者一般为 trust 10-40、favorability 5-30）；",
      "8. 其中 **1-2 个设为开局队友**（isCompanion: true），并说明他们为什么愿意跟着玩家（同行理由写进 description）；",
      "9. 严格贴合世界设定：人物要体现该时代的社会结构与生存处境，不要出现设定里不存在的科技或魔法。",
      "",
      "【输出格式】只输出：",
      '{"npcs":[{"id":"npc-xxx","name":"…","description":"…","locationId":"loc-yyy","level":2,"personality":"…","initialRelationship":{"trust":20,"hostility":0,"respect":5,"favorability":10},"isCompanion":true}]}',
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 校验并规范化 AI 生成的地点（纯函数，便于测试）。
 * 丢弃项与原因逐条返回；本次地点允许前向引用，但最终必须连通已有地点或开局起点。
 */
export function normalizeGeneratedLocations(
  raw: unknown,
  world: WorldDefinition,
  limit: number,
): GeneratedLocations {
  const result: GeneratedLocations = { locations: [], connections: [], dropped: [], notes: [] };
  const knownLocationIds = new Set(world.locations.map((l) => l.id));
  const knownConnectionPairs = new Set(world.connections.map((c) => `${c.fromId}->${c.toId}`));
  const entries = asArray(asRecord(raw).locations);
  const seenIds = new Set(knownLocationIds);
  const candidates: Array<{ index: number; location: LocationDefinition; fromId: string; minutes: number }> = [];
  const dropped: Array<{ index: number; reason: string }> = [];
  const reject = (index: number, reason: string): void => { dropped.push({ index, reason }); };

  for (const [index, entry] of entries.slice(0, limit).entries()) {
    const item = asRecord(entry);
    const id = text(item.id);
    const name = text(item.name);
    const description = text(item.description);
    const type = text(item.type);
    const danger = Number(item.dangerLevel);

    if (!LOCATION_ID_RE.test(id)) {
      reject(index, `地点 id 非法：${id || "(空)"}`);
      continue;
    }
    if (seenIds.has(id)) {
      reject(index, `地点 id 与已有/本次生成重复：${id}`);
      continue;
    }
    if (!name) {
      reject(index, `地点「${id}」缺少名称`);
      continue;
    }
    if (name.length > MAX_LOCATION_NAME_LENGTH) {
      reject(index, `地点「${name}」名称过长（>${MAX_LOCATION_NAME_LENGTH} 字）`);
      continue;
    }
    if (description.length > MAX_LOCATION_DESCRIPTION_LENGTH) {
      reject(index, `地点「${name}」描述过长（>${MAX_LOCATION_DESCRIPTION_LENGTH} 字）`);
      continue;
    }
    if (!LOCATION_TYPES.has(type)) {
      reject(index, `地点「${name}」类型非法：${type || "(空)"}`);
      continue;
    }

    const location: LocationDefinition = {
      id,
      name,
      description,
      type: type as LocationDefinition["type"],
      dangerLevel: Number.isFinite(danger) ? Math.min(10, Math.max(0, Math.floor(danger))) : 1,
      discoveredByDefault: item.discoveredByDefault === true,
    };
    const minutesRaw = Number(item.travelMinutes);
    const minutes = Number.isFinite(minutesRaw) ? Math.min(MAX_TRAVEL_MINUTES, Math.max(1, Math.floor(minutesRaw))) : 15;
    seenIds.add(id);
    candidates.push({ index, location, fromId: text(item.connectFromId), minutes });
  }

  // 空世界选择第一个未指定连接起点的有效地点为根；其他地点必须能追溯到根或已有地点。
  const accepted = new Set<string>();
  const root = knownLocationIds.size === 0 ? candidates.find((candidate) => !candidate.fromId) : undefined;
  if (root) { accepted.add(root.location.id); knownLocationIds.add(root.location.id); }
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of candidates) {
      const { location, fromId } = candidate;
      if (accepted.has(location.id) || !fromId || fromId === location.id || !knownLocationIds.has(fromId)) continue;
      accepted.add(location.id);
      knownLocationIds.add(location.id);
      changed = true;
    }
  }
  // 按模型原始顺序展示地点和诊断，即使连接依赖在列表后面。
  for (const candidate of candidates) {
    const { index, location, fromId, minutes } = candidate;
    if (!accepted.has(location.id)) {
      reject(index, !fromId
        ? `地点「${location.name}」缺少连接起点（connectFromId），已丢弃以免成为孤立地点`
        : `地点「${location.name}」的连接起点不存在或指向自身，或无法连接到起点：${fromId}`);
      continue;
    }
    result.locations.push(location);
    if (candidate === root) continue;
    const pair = `${fromId}->${location.id}`;
    if (!knownConnectionPairs.has(pair)) {
      knownConnectionPairs.add(pair);
      result.connections.push({ id: `conn-${fromId}-${location.id}`, fromId, toId: location.id, travelMinutes: minutes, bidirectional: true });
    }
  }
  result.dropped = dropped.sort((a, b) => a.index - b.index).map((item) => item.reason);

  // 开局起点兜底：作者/AI 都没标 discoveredByDefault 时，把第一个地点设为起点（否则无法开局）
  if (result.locations.length > 0 && !result.locations.some((l) => l.discoveredByDefault)) {
    const first = root?.location ?? result.locations[0];
    first.discoveredByDefault = true;
    result.notes.push(`已把「${first.name}」设为默认发现（开局起点）`);
  }
  return result;
}

/** 校验并规范化 AI 生成的 NPC（纯函数，便于测试） */
export function normalizeGeneratedNpcs(raw: unknown, world: WorldDefinition, limit: number): GeneratedNpcs {
  const result: GeneratedNpcs = { npcs: [], dropped: [], notes: [] };
  const locationIds = new Set(world.locations.map((l) => l.id));
  const factionIds = new Set(world.factions.map((f) => f.id));
  const knownNpcIds = new Set((world.npcs ?? []).map((n) => n.id));
  const entries = asArray(asRecord(raw).npcs);

  if (locationIds.size === 0) {
    result.dropped.push("世界里还没有地点：NPC 必须落在某个地点上，请先生成/添加地点");
    return result;
  }

  for (const entry of entries.slice(0, limit)) {
    const item = asRecord(entry);
    const id = text(item.id);
    const name = text(item.name);
    const description = text(item.description);
    const locationId = text(item.locationId);

    if (!LOCATION_ID_RE.test(id)) {
      result.dropped.push(`NPC id 非法：${id || "(空)"}`);
      continue;
    }
    if (knownNpcIds.has(id)) {
      result.dropped.push(`NPC id 与已有/本次生成重复：${id}`);
      continue;
    }
    if (!name) {
      result.dropped.push(`NPC「${id}」缺少名称`);
      continue;
    }
    if (name.length > MAX_NPC_NAME_LENGTH) {
      result.dropped.push(`NPC「${name}」名称过长（>${MAX_NPC_NAME_LENGTH} 字）`);
      continue;
    }
    if (description.length > MAX_NPC_DESCRIPTION_LENGTH) {
      result.dropped.push(`NPC「${name}」描述过长（>${MAX_NPC_DESCRIPTION_LENGTH} 字）`);
      continue;
    }
    if (!locationIds.has(locationId)) {
      result.dropped.push(`NPC「${name}」所在地点不存在：${locationId || "(空)"}`);
      continue;
    }

    const levelRaw = Number(item.level);
    const factionId = text(item.factionId);
    const npc: NpcDefinition = {
      id,
      name,
      description,
      locationId,
      level: Number.isFinite(levelRaw) ? Math.min(10, Math.max(1, Math.floor(levelRaw))) : 1,
    };
    if (factionId && factionIds.has(factionId)) npc.factionId = factionId;
    else if (factionId) result.notes.push(`NPC「${name}」的阵营不存在，已忽略：${factionId}`);

    // 个性提示词（太长会被提示词截断，这里先截断并记一条说明）
    const personality = text(item.personality);
    if (personality) {
      npc.personality = personality.slice(0, MAX_PERSONALITY_LENGTH);
      if (personality.length > MAX_PERSONALITY_LENGTH) {
        result.notes.push(`NPC「${name}」个性提示词过长，已截断到 ${MAX_PERSONALITY_LENGTH} 字`);
      }
    }

    // 初始关系：只取有效数值并钳制到 -100..100
    const relRaw = asRecord(item.initialRelationship);
    const axis = (key: string): number | undefined => {
      const value = Number(relRaw[key]);
      return Number.isFinite(value) ? Math.max(-100, Math.min(100, Math.trunc(value))) : undefined;
    };
    const initialRelationship = {
      trust: axis("trust"),
      hostility: axis("hostility"),
      respect: axis("respect"),
      favorability: axis("favorability"),
    };
    if (Object.values(initialRelationship).some((value) => value !== undefined)) {
      npc.initialRelationship = initialRelationship;
    }

    if (item.isCompanion === true) npc.isCompanion = true;

    result.npcs.push(npc);
    knownNpcIds.add(id);
  }

  const companionCount = result.npcs.filter((npc) => npc.isCompanion).length;
  if (companionCount > 0) result.notes.push(`其中 ${companionCount} 人被设为初始队友（开局即在队伍中）`);
  return result;
}

interface GenerationCallResult {
  payload: unknown;
  usage?: TokenUsage;
  logId: string;
}

async function appendGenerationNormalization(
  logId: string,
  summary: string,
  notes: string[],
  dropped: string[],
): Promise<void> {
  try {
    const log = await requestLogsRepository.get(logId);
    if (!log?.diagnostics) return;
    const details = [summary, notes.length ? `修正说明：${notes.join("；")}` : "", dropped.length ? `丢弃原因：${dropped.slice(0, 12).join("；")}` : ""]
      .filter(Boolean)
      .join("\n");
    log.diagnostics.localParse = `${log.diagnostics.localParse}\n${details}`;
    await requestLogsRepository.put(log);
    await enforceRequestLogStorageLimit();
  } catch {
    // Diagnostic detail is helpful but must never turn a successful generation into a failure.
  }
}

async function callGenerationModel(
  config: AiConfig,
  prompt: { system: string; user: string },
  worldId: string,
  label: string,
  signal?: AbortSignal,
): Promise<GenerationCallResult> {
  const adapter = createAdapter(config);
  const startedAt = Date.now();
  const messages = [
    { role: "system" as const, content: prompt.system },
    { role: "user" as const, content: prompt.user },
  ];
  let responseText = "";
  let localParse = "尚未收到模型响应";
  let responseUsage: TokenUsage | undefined;
  try {
    const response = await managedChat(
      adapter,
      {
        model: modelNameForTask(config, "worldGen"),
        messages,
        temperature: Math.min(GENERATION_TEMPERATURE, config.temperature ?? GENERATION_TEMPERATURE),
        topP: config.topP,
        reasoningEffort: reasoningEffortForTask(config, "worldGen"),
        maxTokens: maxOutputTokensForTask(config, "worldGen"),
        jsonMode: true,
        stream: false,
        extraParams: config.extraParams,
        cacheParams: cacheParamsFor(config.cacheConfig),
        apiKey: resolveApiKey(config),
        baseUrl: config.apiBaseUrl,
        timeoutMs: config.requestTimeoutMs,
        customHeaders: config.customHeaders,
      },
      signal,
      { maxRetries: 2 },
    );
    responseText = response.content;
    responseUsage = response.usage;

    // 先解析再记成功日志：否则「返回不可解析内容」会同时留下成功与失败两条日志（同一次调用记两笔）
    let payload: unknown;
    try {
      payload = parseJsonPayload(response.content);
      localParse = "JSON 解析通过；随后由本地规则器校验字段、范围与引用。";
    } catch (error) {
      localParse = `JSON 解析失败：${(error as Error).message}`;
      throw new Error(`${label}失败：AI 返回的不是有效 JSON（可重试一次，或换用 JSON 模式支持更好的模型）`);
    }

    const log = await writeRequestLog({
      worldId,
      timelineId: "world-gen",
      turnId: WORLD_GEN_TURN_ID,
      providerId: config.providerName,
      modelName: modelNameForTask(config, "worldGen"),
      promptVersion: WORLD_GEN_PROMPT_VERSION,
      channel: "world-gen",
      usage: response.usage ?? {},
      durationMs: Date.now() - startedAt,
      status: "success",
      retryCount: response.retryCount,
      diagnostics: { prompt: messages, responseText, localParse },
      errorMessageSanitized: undefined,
    });
    return { payload, usage: response.usage, logId: log.id };
  } catch (error) {
    const aiError = toAiError(error, resolveApiKey(config) || undefined);
    if (localParse === "尚未收到模型响应") localParse = `请求未完成：${aiError.type} · ${aiError.message}`;
    await writeRequestLog({
      worldId,
      timelineId: "world-gen",
      turnId: WORLD_GEN_TURN_ID,
      providerId: config.providerName,
      modelName: modelNameForTask(config, "worldGen"),
      promptVersion: WORLD_GEN_PROMPT_VERSION,
      channel: "world-gen",
      usage: responseUsage ?? {},
      durationMs: Date.now() - startedAt,
      status: aiError.type === "aborted" ? "aborted" : aiError.type === "timeout" ? "timeout" : "error",
      retryCount: 0,
      diagnostics: { prompt: messages, responseText, localParse },
      errorType: aiError.type,
      errorMessageSanitized: aiError.message,
    });
    throw new Error(`${label}失败：${aiError.message}`);
  }
}

/** 生成地点（含连接）：结果只是候选，作者在世界编辑器里审阅后再保存 */
export async function generateLocations(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedLocations> {
  const count = clampCount(options.count, DEFAULT_LOCATION_COUNT, MAX_LOCATION_COUNT);
  const call = await callGenerationModel(options.config, buildLocationPrompt(options.world, count), options.world.id, "生成地点", options.signal);
  const normalized = normalizeGeneratedLocations(call.payload, options.world, count);
  await appendGenerationNormalization(call.logId, `地点规范化：采用 ${normalized.locations.length} 个、路线 ${normalized.connections.length} 条。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

/**
 * 生成初始队友（专注版）：只要愿意跟着玩家的角色，且必须给出个性提示词与初始关系。
 * 与 `generateNpcs` 的区别：提示词聚焦「同行理由 + 人格 + 初始态度」，并要求全部 isCompanion。
 */
export function buildCompanionPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const base = buildNpcPrompt(world, count);
  // B4/B5：结构化替换取代脆弱的 String.replace 链——任一目标缺失即 throw，避免队友提示静默退化成普通 NPC 提示。
  const user = applyPromptVariants(base.user, [
    { target: "【任务】请生成", replacement: "【任务】请生成可作为**开局队友**的角色（all isCompanion: true）：共", label: "world-gen/companion·任务开头" },
    {
      target: "8. 其中 **1-2 个设为开局队友**（isCompanion: true），并说明他们为什么愿意跟着玩家（同行理由写进 description）；",
      replacement: "8. 每个角色都必须设为开局队友（isCompanion: true），并在 description 里说明愿意同行的理由；",
      label: "world-gen/companion·队友要求",
    },
    {
      target: "9. 严格贴合世界设定：人物要体现该时代的社会结构与生存处境，不要出现设定里不存在的科技或魔法。",
      replacement: [
        "9. 每个角色都必须写清「为什么愿意跟着玩家」（救命之恩、共同目标、交易、被驯养、契约、无处可去等），并体现在 description 里；",
        "10. 队友之间要有差异与摩擦点（性格冲突、立场不同），不要做成一队同质工具人；",
        "11. 严格贴合世界设定：人物要体现该时代的社会结构与生存处境，不要出现设定里不存在的科技或魔法。",
      ].join("\n"),
      label: "world-gen/companion·贴合设定",
    },
  ]);
  return { system: base.system, user };
}

/** 生成 NPC 名册（必须落在已有地点上） */
export async function generateNpcs(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedNpcs> {
  const count = clampCount(options.count, DEFAULT_NPC_COUNT, MAX_NPC_COUNT);
  const call = await callGenerationModel(
    options.config,
    buildNpcPrompt(options.world, count),
    options.world.id,
    "生成 NPC",
    options.signal,
  );
  const normalized = normalizeGeneratedNpcs(call.payload, options.world, count);
  await appendGenerationNormalization(call.logId, `NPC 规范化：采用 ${normalized.npcs.length} 人。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

/** 生成初始队友（含个性提示词与初始关系；全部标记 isCompanion） */
export async function generateCompanions(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedNpcs> {
  const count = clampCount(options.count, 2, MAX_NPC_COUNT);
  const call = await callGenerationModel(
    options.config,
    buildCompanionPrompt(options.world, count),
    options.world.id,
    "生成初始队友",
    options.signal,
  );
  const normalized = normalizeGeneratedNpcs(call.payload, options.world, count);
  // 兜底：模型没勾 isCompanion 时按本入口的语义补齐（否则「生成初始队友」却没入队）
  const companions = normalized.npcs.map((npc) => ({ ...npc, isCompanion: true }));
  await appendGenerationNormalization(call.logId, `初始队友规范化：采用 ${companions.length} 人。`, normalized.notes, normalized.dropped);
  return { ...normalized, npcs: companions, usage: call.usage };
}

// ---------------------------------------------------------------------------
// 快捷建世界：一段提示词 → 可直接开玩的完整世界草稿（基本+世界观 → 地点 → NPC → 任务）
// ---------------------------------------------------------------------------

export interface GeneratedSkeleton {
  patch: {
    name: string;
    description: string;
    era: string;
    geography: string;
    socialStructure: string;
    style: WorldDefinition["style"];
    lore: WorldLore;
    attributeDefinitions: AttributeDefinition[];
    story?: WorldStory;
  };
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

export interface GeneratedQuests {
  quests: QuestDefinition[];
  dropped: string[];
  notes: string[];
  usage?: TokenUsage;
}

export function buildWorldPrompt(brief: string): { system: string; user: string } {
  const attributeExample: AttributeDefinition[] = [
    { id: "strength", name: "体能", abbreviation: "体能", min: 0, max: 10, defaultValue: 4, description: "攀爬、近战与搬运", isPrimary: true },
    { id: "agility", name: "反应", abbreviation: "反应", min: 0, max: 10, defaultValue: 5, description: "潜行、闪避与快速动作", isPrimary: true },
    { id: "constitution", name: "耐受", abbreviation: "耐受", min: 0, max: 10, defaultValue: 5, description: "疾病、饥饿与疲劳抵抗", isPrimary: true },
    { id: "intelligence", name: "生存学识", abbreviation: "学识", min: 0, max: 10, defaultValue: 4, description: "辨认旧设备、制定计划与推理", isPrimary: true },
    { id: "perception", name: "警觉", abbreviation: "警觉", min: 0, max: 10, defaultValue: 5, description: "发现足迹、伏击与环境变化", isPrimary: true },
    { id: "charisma", name: "威望", abbreviation: "威望", min: 0, max: 10, defaultValue: 3, description: "谈判、建立信任与影响他人", isPrimary: true },
    { id: "sanity", name: "理智", abbreviation: "SAN", min: 0, max: 100, defaultValue: 65, description: "抵御未知侵蚀的程度", isPrimary: false },
  ];
  const outputExample = {
    name: "…", description: "…", era: "…", geography: "…", socialStructure: "…", style: "post_apocalyptic",
    lore: { history: ["…"], techLevel: "…", naturalLaws: ["…"], supernaturalRules: ["…"] },
    attributeDefinitions: attributeExample,
    story: { premise: "…", centralConflict: "…", canon: ["…"], milestones: [{ id: "beat-1", title: "…", situation: "…" }], divergencePolicy: "尊重玩家的拒绝与改变，以行动后果调整局势" },
  };
  return {
    system: "你是资深 TRPG 世界设定师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【作者的一句话/一段设定】",
      brief.trim(),
      "",
      "【任务】请把它扩展成一个可玩的文字冒险世界：",
      `1. name：世界名（不超过 ${MAX_WORLD_NAME_LENGTH} 字，有辨识度）；`,
      `2. description：一句话简介（不超过 ${MAX_WORLD_DESCRIPTION_LENGTH} 字），交代主角处境与世界基调；`,
      `3. era：时代（不超过 ${MAX_ERA_LENGTH} 字，例如「旧都市文明崩溃后第十七年」）；`,
      `4. geography：地理（不超过 ${MAX_GEOGRAPHY_LENGTH} 字，写清主要区域与它们的相对位置，后续要据此生成地点与路线）；`,
      `5. socialStructure：社会结构（不超过 ${MAX_SOCIAL_LENGTH} 字，谁掌权、谁被压迫、交易与暴力如何运作）；`,
      "6. style：从 fantasy / sci_fi / modern / post_apocalyptic / mystery / cthulhu / custom 中选一个最贴近的；",
      `7. lore.history：2-${MAX_LORE_ITEMS} 条历史事件（每条不超过 ${MAX_LORE_ITEM_LENGTH} 字，按时间顺序）；`,
      `8. lore.techLevel：科技/魔法水平（不超过 ${MAX_TECH_LENGTH} 字，明确「有魔法 / 无魔法」「有什么技术、缺什么技术」）；`,
      `9. lore.naturalLaws：1-${MAX_LORE_ITEMS} 条自然法则（每条不超过 ${MAX_LORE_ITEM_LENGTH} 字，例如资源匮乏、昼夜温差、疾病风险）；`,
      `10. lore.supernaturalRules：1-${MAX_LORE_ITEMS} 条超自然或类超自然规则（每条不超过 ${MAX_LORE_ITEM_LENGTH} 字；若设定里没有超自然力量，就写清「不存在什么」以及被误认为超自然的机制）。`,
      "",
      "11. story：剧情骨架。premise 是开场处境；centralConflict 是核心冲突；canon 为 2-6 条不可随意改写的客观事实；milestones 为 2-5 个有序的局势节点（id/title/situation），只描述外界局势，不写玩家必定采取的行动；divergencePolicy 说明玩家拒绝、绕路或倒戈后按真实后果分支，不强行拉回。不要预定玩家台词、感情、选择或胜负。",
      "12. attributeDefinitions：为玩家设计适合本世界的主属性，并给出名称、缩写、说明、最小值、最大值和开局默认值。必须保留 strength（体能/力量）、agility（灵活/速度）、constitution（耐力/韧性）、intelligence（知识/思维）、perception（观察/直觉）、charisma（交涉/影响）六个公式锚点 ID，但名称和说明要按世界观自然改写（例如无魔法世界可把 intelligence 表述为生存学识，把 charisma 表述为威望或谈判力）；可再增加至多 2 个世界专属属性，使用稳定的小写英文 slug ID。按题材选取有意义的刻度，范围必须是 0-1000 之间的整数且 min ≤ defaultValue ≤ max；低数值写实世界可用 0-10，常规冒险可用 1-100，宏大数值世界可用 0-1000，不要无理由套用统一的 1-100。默认值代表普通初始玩家，不代表满级角色。六个公式锚点必须设为 isPrimary:true。",
      "要求：忠于作者给的设定，不要替换题材、不要加入与设定矛盾的元素（作者说没有魔法就不要有魔法）；用中文输出。",
      "",
      "【输出格式】只输出：",
      JSON.stringify(outputExample),
    ].join("\n"),
  };
}

/**
 * 数值 ID 仍保留规则公式依赖的六个锚点；名称、刻度和起始值由 AI 按题材设计。
 * 另允许最多两个世界专属属性，供 UI、成长和叙事使用。
 */
export function normalizeGeneratedAttributes(
  raw: unknown,
  base: WorldDefinition,
  notes: string[] = [],
): AttributeDefinition[] {
  const candidates = asArray(raw).map(asRecord);
  const baseById = new Map(base.attributeDefinitions.map((attr) => [attr.id, attr]));
  const defaultById = new Map(DEFAULT_ATTRIBUTES.map((attr) => [attr.id, attr]));
  const used = new Set<string>();
  const normalizeNumber = (value: unknown, fallback: number): number => {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.max(ATTRIBUTE_VALUE_MIN, Math.min(ATTRIBUTE_VALUE_MAX, Math.round(value)));
  };
  const cleanOne = (candidate: Record<string, unknown>, fallback: AttributeDefinition, forcePrimary: boolean): AttributeDefinition => {
    let min = normalizeNumber(candidate.min, fallback.min);
    let max = normalizeNumber(candidate.max, fallback.max);
    if (typeof candidate.min === "number" && normalizeNumber(candidate.min, fallback.min) !== Math.round(candidate.min)) notes.push(`属性「${fallback.name}」最小值超出 0~1000，已收敛到允许范围`);
    if (typeof candidate.max === "number" && normalizeNumber(candidate.max, fallback.max) !== Math.round(candidate.max)) notes.push(`属性「${fallback.name}」最大值超出 0~1000，已收敛到允许范围`);
    if (min > max) {
      [min, max] = [max, min];
      notes.push(`属性「${fallback.name}」的最小值与最大值顺序颠倒，已自动调整`);
    }
    const defaultValue = Math.max(min, Math.min(max, normalizeNumber(candidate.defaultValue, fallback.defaultValue)));
    if (typeof candidate.defaultValue === "number" && Number.isFinite(candidate.defaultValue) && defaultValue !== Math.round(candidate.defaultValue)) {
      notes.push(`属性「${fallback.name}」的默认值超出范围，已调整到 ${defaultValue}`);
    }
    const abbreviation = text(candidate.abbreviation).slice(0, 6) || fallback.abbreviation;
    const description = text(candidate.description).slice(0, MAX_ATTRIBUTE_DESCRIPTION_LENGTH) || fallback.description;
    return {
      id: fallback.id,
      name: text(candidate.name).slice(0, MAX_ATTRIBUTE_NAME_LENGTH) || fallback.name,
      abbreviation,
      min,
      max,
      defaultValue,
      description,
      isPrimary: forcePrimary || candidate.isPrimary === true,
    };
  };

  // Keep core formula identifiers even when an incomplete model response omits one.
  const core = DEFAULT_ATTRIBUTES.map((standard) => {
    const candidate = candidates.find((item) => item.id === standard.id);
    const fallback = baseById.get(standard.id) ?? defaultById.get(standard.id) ?? standard;
    if (!candidate) notes.push(`AI 未设计「${fallback.name}」属性，已保留默认定义`);
    used.add(standard.id);
    return cleanOne(candidate ?? {}, fallback, true);
  });

  const extras: AttributeDefinition[] = [];
  for (const candidate of candidates) {
    const id = text(candidate.id);
    if (!id || used.has(id) || !/^[a-z][a-z0-9_-]{2,31}$/.test(id) || !text(candidate.name)) continue;
    if (extras.length >= MAX_ATTRIBUTE_COUNT - core.length) {
      notes.push("世界专属属性超过 2 项，只保留前 2 项");
      break;
    }
    used.add(id);
    const fallback: AttributeDefinition = {
      id,
      name: text(candidate.name).slice(0, MAX_ATTRIBUTE_NAME_LENGTH),
      abbreviation: text(candidate.abbreviation).slice(0, 6) || id.slice(0, 6).toUpperCase(),
      min: 0,
      max: 100,
      defaultValue: 10,
      description: "",
      isPrimary: false,
    };
    extras.push(cleanOne(candidate, fallback, false));
  }
  return [...core, ...extras];
}

/** 校验并规范化世界骨架（纯函数）：字段截断/上限、style 白名单，空值保留原设置 */
export function normalizeWorldSkeleton(raw: unknown, base: WorldDefinition): GeneratedSkeleton {
  const item = asRecord(raw);
  const dropped: string[] = [];
  const notes: string[] = [];

  const capText = (value: unknown, max: number, label: string): string => {
    const raw2 = text(value);
    if (!raw2) return "";
    if (raw2.length <= max) return raw2;
    notes.push(`${label}超出 ${max} 字，已截断`);
    return raw2.slice(0, max);
  };
  const capList = (value: unknown, label: string): string[] => {
    const list = asArray(value)
      .map((entry) => text(entry))
      .filter((entry) => entry.length > 0);
    if (list.length > MAX_LORE_ITEMS) {
      notes.push(`${label}条目过多（${list.length}），只保留前 ${MAX_LORE_ITEMS} 条`);
    }
    return list.slice(0, MAX_LORE_ITEMS).map((entry) => entry.slice(0, MAX_LORE_ITEM_LENGTH));
  };

  const styleRaw = text(item.style).toLowerCase();
  let style = base.style;
  if (WORLD_STYLES.has(styleRaw)) style = styleRaw as WorldDefinition["style"];
  else if (styleRaw) notes.push(`风格「${styleRaw}」不在可选值内，已保留原设置（${base.style}）`);

  const name = capText(item.name, MAX_WORLD_NAME_LENGTH, "世界名");
  if (!name) dropped.push("AI 未给出世界名，已保留原名称");
  const description = capText(item.description, MAX_WORLD_DESCRIPTION_LENGTH, "简介");

  const loreRaw = asRecord(item.lore);
  const history = capList(loreRaw.history, "历史事件");
  const naturalLaws = capList(loreRaw.naturalLaws, "自然法则");
  const supernaturalRules = capList(loreRaw.supernaturalRules, "超自然规则");
  return {
    patch: {
      name: name || base.name,
      description: description || base.description,
      era: capText(item.era, MAX_ERA_LENGTH, "时代") || base.era,
      geography: capText(item.geography, MAX_GEOGRAPHY_LENGTH, "地理") || base.geography,
      socialStructure: capText(item.socialStructure, MAX_SOCIAL_LENGTH, "社会结构") || base.socialStructure,
      style,
      lore: {
        history: history.length ? history : [...base.lore.history],
        naturalLaws: naturalLaws.length ? naturalLaws : [...base.lore.naturalLaws],
        techLevel: capText(loreRaw.techLevel, MAX_TECH_LENGTH, "科技水平") || base.lore.techLevel,
        supernaturalRules: supernaturalRules.length ? supernaturalRules : [...base.lore.supernaturalRules],
      },
      attributeDefinitions: normalizeGeneratedAttributes(item.attributeDefinitions, base, notes),
      story: normalizeWorldStory(item.story, base, notes) ?? base.story,
    },
    dropped,
    notes,
  };
}

export function buildQuestPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const locationLines = world.locations
    .slice(0, 40)
    .map((l) => `- ${l.id} | ${l.name} | ${l.type}`)
    .join("\n");
  const npcLines = (world.npcs ?? [])
    .slice(0, 40)
    .map((n) => `- ${n.id} | ${n.name} | ${n.locationId}`)
    .join("\n");
  const itemLines = world.items.slice(0, 20).map((i) => `- ${i.id} | ${i.name}`).join("\n");
  return {
    system: "你是资深 TRPG 任务设计师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      "【可用的地点】（reach 目标只能取这里的 id）",
      locationLines || "（无地点）",
      "",
      "【可用的 NPC】（talk 目标只能取这里的 id）",
      npcLines || "（无 NPC）",
      itemLines ? `\n【可用的物品】（collect 目标只能取这里的 id）\n${itemLines}` : "",
      "",
      `【任务】请设计 ${count} 条任务（其中 1 条 main 主线，其余 side 支线），要求：`,
      "1. id 唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 quest- 前缀）；",
      `2. title 不超过 ${MAX_QUEST_TITLE_LENGTH} 字；description 不超过 ${MAX_QUEST_DESCRIPTION_LENGTH} 字，写清委托来源与目标；`,
      `3. stages：1-${MAX_STAGES_PER_QUEST} 个阶段，每阶段给 title、description 与该阶段的 objectives；`,
      `4. 每个 objective 给 objectiveId（英文短横线风格）、description（不超过 ${MAX_OBJECTIVE_DESCRIPTION_LENGTH} 字）、type（${OBJECTIVE_TYPES.join("/")}）、targetId（reach 填地点 id、talk/kill 填 NPC id、collect 填物品 id；**kill 必须给出要击杀的 NPC id**）、required（整数 ${OBJECTIVE_REQUIRED_MIN}-${OBJECTIVE_REQUIRED_MAX}，通常 1-3）；`,
      "5. 主线任务的目标要覆盖至少 2 个不同地点，能引导玩家走遍世界；支线聚焦某个地点或某个 NPC；",
      `6. rewards：experience（0-${MAX_QUEST_EXPERIENCE}）、gold（0-${MAX_QUEST_GOLD}）；`,
      "7. 严格贴合世界设定，目标必须引用上面列出的真实 id，不要编造地点或 NPC。",
      "",
      "【输出格式】只输出：",
      '{"quests":[{"id":"quest-xxx","title":"…","description":"…","type":"main","stages":[{"title":"…","description":"…","objectives":[{"objectiveId":"go-xxx","description":"…","type":"reach","targetId":"loc-xxx","required":1}]}],"rewards":{"experience":200,"gold":80}}]}',
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

/**
 * 校验并规范化任务（纯函数）：
 * - stages 内的 objectives 是唯一来源；扁平 `objectives` 取各阶段并集（引擎按扁平列表判定目标完成与阶段推进）；
 * - 目标 targetId 必须指向真实的地点/NPC/物品，否则丢弃该目标（记录原因）；
 * - 成功条件一律用内置条件 `questObjectivesCompleted`（不引入需要注册的自定义条件）；
 * - 奖励钳制到上限，生成的任务一律不可重复（避免刷奖励）。
 */
export function normalizeGeneratedQuests(raw: unknown, world: WorldDefinition, limit: number): GeneratedQuests {
  const result: GeneratedQuests = { quests: [], dropped: [], notes: [] };
  const locationIds = new Set(world.locations.map((l) => l.id));
  const npcIds = new Set((world.npcs ?? []).map((n) => n.id));
  const itemIds = new Set(world.items.map((i) => i.id));
  const knownQuestIds = new Set(world.quests.map((q) => q.id));
  const currencyId = world.currencies[0]?.id ?? "gold";

  for (const entry of asArray(asRecord(raw).quests).slice(0, limit)) {
    const item = asRecord(entry);
    const id = text(item.id);
    const title = text(item.title);
    const description = text(item.description);
    const typeRaw = text(item.type) || "side";

    if (!LOCATION_ID_RE.test(id)) {
      result.dropped.push(`任务 id 非法：${id || "(空)"}`);
      continue;
    }
    if (knownQuestIds.has(id)) {
      result.dropped.push(`任务 id 与已有/本次生成重复：${id}`);
      continue;
    }
    if (!title) {
      result.dropped.push(`任务「${id}」缺少标题`);
      continue;
    }
    if (title.length > MAX_QUEST_TITLE_LENGTH) {
      result.dropped.push(`任务「${title}」标题过长（>${MAX_QUEST_TITLE_LENGTH} 字）`);
      continue;
    }
    if (typeRaw === "weekly") {
      result.dropped.push(`任务「${title}」是周任务（weekly 不进世界文档）`);
      continue;
    }
    const questType: QuestDefinition["type"] = typeRaw === "main" || typeRaw === "hidden" ? typeRaw : "side";

    const stages: QuestStageDefinition[] = [];
    const flatObjectives: ObjectiveDefinition[] = [];
    const seenObjectiveIds = new Set<string>();
    for (const stageEntry of asArray(item.stages).slice(0, MAX_STAGES_PER_QUEST)) {
      const stage = asRecord(stageEntry);
      const stageObjectives: ObjectiveDefinition[] = [];
      for (const objectiveEntry of asArray(stage.objectives).slice(0, MAX_OBJECTIVES_PER_QUEST)) {
        const objectiveRaw = asRecord(objectiveEntry);
        const objectiveId = text(objectiveRaw.objectiveId) || `obj-${flatObjectives.length + 1}`;
        const objectiveType = text(objectiveRaw.type);
        if (!(OBJECTIVE_TYPES as readonly string[]).includes(objectiveType)) {
          result.dropped.push(`任务「${title}」目标类型非法：${objectiveType || "(空)"}`);
          continue;
        }
        const targetId = text(objectiveRaw.targetId);
        if (targetId) {
          const exists =
            objectiveType === "reach"
              ? locationIds.has(targetId)
              : objectiveType === "collect"
                ? itemIds.has(targetId)
                : npcIds.has(targetId);
          if (!exists) {
            result.dropped.push(`任务「${title}」的目标不存在（${objectiveType}）：${targetId}`);
            continue;
          }
        } else {
          // B5：kill 目标同样必填 targetId（指向具体 NPC/怪物），否则无法判定完成
          result.dropped.push(`任务「${title}」的 ${objectiveType} 目标缺少 targetId`);
          continue;
        }
        const requiredRaw = Number(objectiveRaw.required);
        const objective: ObjectiveDefinition = {
          objectiveId,
          description: text(objectiveRaw.description).slice(0, MAX_OBJECTIVE_DESCRIPTION_LENGTH) || `${objectiveType} 目标`,
          type: objectiveType as ObjectiveDefinition["type"],
          required: Number.isFinite(requiredRaw) ? Math.min(OBJECTIVE_REQUIRED_MAX, Math.max(OBJECTIVE_REQUIRED_MIN, Math.floor(requiredRaw))) : 1,
        };
        if (targetId) objective.targetId = targetId;
        if (!seenObjectiveIds.has(objectiveId)) {
          seenObjectiveIds.add(objectiveId);
          flatObjectives.push(objective);
        }
        stageObjectives.push(objective);
      }
      if (stageObjectives.length === 0) continue;
      stages.push({
        stageIndex: stages.length,
        title: text(stage.title).slice(0, MAX_QUEST_TITLE_LENGTH) || `阶段 ${stages.length + 1}`,
        description: text(stage.description).slice(0, MAX_QUEST_DESCRIPTION_LENGTH),
        objectives: stageObjectives,
      });
    }
    if (stages.length === 0) {
      result.dropped.push(`任务「${title}」没有任何有效目标，已丢弃`);
      continue;
    }

    const rewardsRaw = asRecord(item.rewards);
    const currenciesRaw = asRecord(rewardsRaw.currencies);
    const experienceRaw = Math.floor(Number(rewardsRaw.experience) || 0);
    const goldRaw = Math.floor(Number(rewardsRaw.gold ?? currenciesRaw[currencyId]) || 0);
    const targets = flatObjectives.map((o) => o.targetId).filter((t): t is string => !!t);

    result.quests.push({
      id,
      title,
      description: description.slice(0, MAX_QUEST_DESCRIPTION_LENGTH),
      type: questType,
      repeatable: false,
      prerequisites: [],
      stages,
      objectives: flatObjectives,
      successConditions: [{ kind: "questObjectivesCompleted", questId: id }],
      failureConditions: [],
      rewards: {
        experience: Math.min(MAX_QUEST_EXPERIENCE, Math.max(0, experienceRaw)),
        currencies: goldRaw > 0 ? { [currencyId]: Math.min(MAX_QUEST_GOLD, goldRaw) } : {},
        unlocks: [],
      },
      relatedCharacters: [...new Set(targets.filter((t) => npcIds.has(t)))],
      relatedLocations: [...new Set(targets.filter((t) => locationIds.has(t)))],
    });
    knownQuestIds.add(id);
  }
  return result;
}

export async function generateWorldSkeleton(options: {
  brief: string;
  base: WorldDefinition;
  config: AiConfig;
  signal?: AbortSignal;
}): Promise<GeneratedSkeleton> {
  const call = await callGenerationModel(
    options.config,
    buildWorldPrompt(options.brief),
    options.base.id,
    "生成世界设定",
    options.signal,
  );
  const normalized = normalizeWorldSkeleton(call.payload, options.base);
  await appendGenerationNormalization(call.logId, `世界骨架规范化：采用《${normalized.patch.name}》，玩家属性 ${normalized.patch.attributeDefinitions.length} 项，剧情节点 ${normalized.patch.story?.milestones.length ?? 0} 项。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

export async function generateQuests(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedQuests> {
  const count = clampCount(options.count, DEFAULT_QUEST_COUNT, MAX_QUEST_COUNT);
  const call = await callGenerationModel(
    options.config,
    buildQuestPrompt(options.world, count),
    options.world.id,
    "生成任务",
    options.signal,
  );
  const normalized = normalizeGeneratedQuests(call.payload, options.world, count);
  await appendGenerationNormalization(call.logId, `任务规范化：采用 ${normalized.quests.length} 条。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

export function buildItemPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const currencyId = world.currencies[0]?.id ?? "gold";
  const currencyName = world.currencies[0]?.name ?? "金币";
  const attrLines = world.attributeDefinitions.map((a) => `${a.id} (${a.name})`).join(", ");

  return {
    system: "你是资深 TRPG 物品与装备数值设计师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      `【可用属性】装备属性加成只能使用以下已有属性 ID：${attrLines || "无"}`,
      `【通用货币】${currencyName} (${currencyId})`,
      "",
      `【物品要求】请设计 ${count} 个贴合世界观的特色物品/装备（包含 1-2 件武器、1 件防具、1-2 件消耗品/特殊道具），要求：`,
      "1. id 唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 item- 前缀）；",
      `2. name 不超过 ${MAX_ITEM_NAME_LENGTH} 字；description 不超过 ${MAX_ITEM_DESCRIPTION_LENGTH} 字；`,
      `3. category：从 ${ITEM_CATEGORIES.join(" / ")} 中选择；`,
      `4. rarity：从 ${ITEM_RARITIES.join(" / ")} 中选择；`,
      `5. equipSlot：从 ${ITEM_EQUIP_SLOTS.join("/")} 中选择（武器通常 main_hand，防具 head/body/legs/feet，饰品 accessory），非装备留空或 null；`,
      `6. equipmentBonuses：装备属性加成对象，键为可用属性 ID，值为 ${EQUIPMENT_BONUS_MIN}-${EQUIPMENT_BONUS_MAX} 整数，非装备留空；`,
      `7. buyPrice (${ITEM_BUY_PRICE_MIN}-${ITEM_BUY_PRICE_MAX}) 与 sellPrice (通常为买价的一半)；`,
      "8. consumable：消耗品填 true，装备与其他填 false；",
      "",
      "【输出格式】只输出：",
      '{"items":[{"id":"item-xxx","name":"…","category":"weapon","rarity":"common","description":"…","equipSlot":"main_hand","equipmentBonuses":{"atk":5},"buyPrice":30,"sellPrice":15,"consumable":false}]}',
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

export function normalizeGeneratedItems(raw: unknown, world: WorldDefinition, limit: number): GeneratedItems {
  const result: GeneratedItems = { items: [], dropped: [], notes: [] };
  const itemsRaw = asArray(asRecord(raw).items);
  const currencyId = world.currencies[0]?.id ?? "gold";
  const validAttributes = new Set(world.attributeDefinitions.map((a) => a.id));
  const knownItemIds = new Set(world.items.map((i) => i.id));

  const validCategories = new Set<string>([...ITEM_CATEGORIES]);
  const validRarities = new Set<string>([...ITEM_RARITIES]);
  const validSlots = new Set<string>([...ITEM_EQUIP_SLOTS]);

  for (const entry of itemsRaw) {
    if (result.items.length >= limit) break;
    const item = asRecord(entry);
    const id = text(item.id);
    const name = text(item.name);
    const description = text(item.description);
    const categoryRaw = text(item.category).toLowerCase();
    const rarityRaw = text(item.rarity).toLowerCase();

    if (!id || !LOCATION_ID_RE.test(id)) {
      result.dropped.push(`物品 ID 格式非法：${id || "(空)"}`);
      continue;
    }
    if (knownItemIds.has(id)) {
      result.dropped.push(`物品 ID 重复：${id}`);
      continue;
    }
    if (!name) {
      result.dropped.push(`物品「${id}」缺少名称`);
      continue;
    }
    if (name.length > MAX_ITEM_NAME_LENGTH) {
      result.dropped.push(`物品「${name}」名称过长（>${MAX_ITEM_NAME_LENGTH} 字）`);
      continue;
    }

    const category = validCategories.has(categoryRaw) ? categoryRaw : "misc";
    const rarity = validRarities.has(rarityRaw) ? (rarityRaw as ItemDefinition["rarity"]) : "common";
    const isEquipment = category === "weapon" || category === "armor" || category === "accessory";
    const equipSlotRaw = text(item.equipSlot).toLowerCase();
    const equipSlot = isEquipment && validSlots.has(equipSlotRaw) ? equipSlotRaw : (category === "weapon" ? "main_hand" : category === "armor" ? "body" : undefined);

    const bonuses: Record<string, number> = {};
    if (isEquipment && typeof item.equipmentBonuses === "object" && item.equipmentBonuses !== null) {
      for (const [attrId, val] of Object.entries(item.equipmentBonuses as Record<string, unknown>)) {
        if (validAttributes.has(attrId) && Number.isFinite(Number(val))) {
          bonuses[attrId] = Math.min(EQUIPMENT_BONUS_MAX, Math.max(EQUIPMENT_BONUS_MIN, Math.floor(Number(val))));
        }
      }
    }

    const buyPrice = Math.max(ITEM_BUY_PRICE_MIN, Math.min(ITEM_BUY_PRICE_MAX, Math.floor(Number(item.buyPrice) || 10)));
    const sellPrice = Math.max(1, Math.min(buyPrice, Math.floor(Number(item.sellPrice) || Math.floor(buyPrice / 2))));
    const consumable = Boolean(item.consumable) || category === "consumable";

    const useEffects: RuleEffect[] = [];
    if (consumable) {
      useEffects.push({ kind: "heal", amount: 20 });
    }
    for (const [attr, amount] of Object.entries(bonuses)) {
      useEffects.push({ kind: "attributeBonus", attribute: attr, amount, temporary: false });
    }

    result.items.push({
      id,
      name,
      description: description.slice(0, MAX_ITEM_DESCRIPTION_LENGTH),
      category,
      rarity,
      weight: isEquipment ? 1.5 : 0.2,
      maxStack: isEquipment ? 1 : 99,
      buyPrice,
      sellPrice,
      currencyId,
      equipSlot,

      unique: rarity === "unique",
      tradeable: true,
      droppable: true,
      consumable,
      useEffects: useEffects.length > 0 ? useEffects : undefined,
    });
    knownItemIds.add(id);
  }
  return result;
}

export async function generateItems(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedItems> {
  const count = clampCount(options.count, DEFAULT_ITEM_COUNT, MAX_ITEM_COUNT);
  const call = await callGenerationModel(
    options.config,
    buildItemPrompt(options.world, count),
    options.world.id,
    "生成物品",
    options.signal,
  );
  const normalized = normalizeGeneratedItems(call.payload, options.world, count);
  await appendGenerationNormalization(call.logId, `物品规范化：采用 ${normalized.items.length} 件。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

export function buildSkillPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  return {
    system: "你是资深 TRPG 战斗与法术设计师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      `【技能要求】请设计 ${count} 个符合世界风格的主动技能（包含攻击、防御/治疗或战术效果），要求：`,
      "1. id 唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 skill- 前缀）；",
      `2. name 不超过 ${MAX_SKILL_NAME_LENGTH} 字；description 不超过 ${MAX_SKILL_DESCRIPTION_LENGTH} 字；`,
      `3. target：从 ${SKILL_TARGETS.join(" / ")} 中选择（攻击通常为 enemy，治疗通常为 ally 或 self）；`,
      `4. cost：资源消耗，resource 可选 mp 或 stamina，amount 为 ${SKILL_COST_MIN}-${SKILL_COST_MAX} 整数；`,
      `5. cooldownTurns：本人行动冷却回合（${SKILL_COOLDOWN_MIN}-${SKILL_COOLDOWN_MAX} 整数）；`,
      "6. damageMultiplier：攻击技能伤害倍率公式，如 1.2 或 1.5，辅助/治疗技能填 0 或留空；",
      "7. effects：数组，包含基础效果：",
      "   - 伤害：{\"kind\":\"damage\",\"amount\":20,\"damageType\":\"physical\"或\"magical\"}",
      "   - 治疗：{\"kind\":\"heal\",\"amount\":25}",
      "   - 恢复：{\"kind\":\"resourceRestore\",\"resource\":\"mp\"或\"stamina\",\"amount\":15}",
      "",
      "【输出格式】只输出：",
      '{"skills":[{"id":"skill-xxx","name":"…","description":"…","target":"enemy","maxLevel":5,"cost":{"resource":"stamina","amount":10},"cooldownTurns":1,"damageMultiplier":"1.2","effects":[{"kind":"damage","amount":20,"damageType":"physical"}]}]}',
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

export function normalizeGeneratedSkills(raw: unknown, world: WorldDefinition, limit: number): GeneratedSkills {
  const result: GeneratedSkills = { skills: [], initialSkills: [], dropped: [], notes: [] };
  const skillsRaw = asArray(asRecord(raw).skills);
  const knownSkillIds = new Set(world.skills.map((s) => s.id));
  const validTargets = new Set<string>([...SKILL_TARGETS]);

  for (const entry of skillsRaw) {
    if (result.skills.length >= limit) break;
    const skill = asRecord(entry);
    const id = text(skill.id);
    const name = text(skill.name);
    const description = text(skill.description);
    const targetRaw = text(skill.target).toLowerCase();

    if (!id || !LOCATION_ID_RE.test(id)) {
      result.dropped.push(`技能 ID 格式非法：${id || "(空)"}`);
      continue;
    }
    if (knownSkillIds.has(id)) {
      result.dropped.push(`技能 ID 重复：${id}`);
      continue;
    }
    if (!name) {
      result.dropped.push(`技能「${id}」缺少名称`);
      continue;
    }
    if (name.length > MAX_SKILL_NAME_LENGTH) {
      result.dropped.push(`技能「${name}」名称过长（>${MAX_SKILL_NAME_LENGTH} 字）`);
      continue;
    }

    const target = validTargets.has(targetRaw) ? (targetRaw as SkillDefinition["target"]) : "enemy";
    const costRaw = asRecord(skill.cost);
    const resRaw = text(costRaw.resource).toLowerCase();
    const resource = resRaw === "mp" ? "mp" : "stamina";
    const costAmount = Math.max(SKILL_COST_MIN, Math.min(SKILL_COST_MAX, Math.floor(Number(costRaw.amount) || 10)));
    const cooldownTurns = Math.max(SKILL_COOLDOWN_MIN, Math.min(SKILL_COOLDOWN_MAX, Math.floor(Number(skill.cooldownTurns) || 0)));

    const effects: SkillEffect[] = [];
    for (const effEntry of asArray(skill.effects)) {
      const eff = asRecord(effEntry);
      const kind = text(eff.kind);
      if (kind === "damage") {
        effects.push({
          kind: "damage",
          amount: Math.max(1, Math.min(200, Math.floor(Number(eff.amount) || 20))),
          damageType: text(eff.damageType) === "magical" ? "magical" : "physical",
        });
      } else if (kind === "heal") {
        effects.push({
          kind: "heal",
          amount: Math.max(1, Math.min(200, Math.floor(Number(eff.amount) || 20))),
        });
      } else if (kind === "restoreMp" || (kind === "resourceRestore" && text(eff.resource) === "mp")) {
        effects.push({
          kind: "restoreMp",
          amount: Math.max(1, Math.min(100, Math.floor(Number(eff.amount) || 10))),
        });
      } else if (kind === "restoreStamina" || (kind === "resourceRestore" && text(eff.resource) === "stamina")) {
        effects.push({
          kind: "restoreStamina",
          amount: Math.max(1, Math.min(100, Math.floor(Number(eff.amount) || 10))),
        });
      }
    }
    if (effects.length === 0) {
      effects.push({ kind: "damage", amount: 15, damageType: "physical" });
    }

    const damageMultiplier = skill.damageMultiplier ? String(skill.damageMultiplier).slice(0, 10) : undefined;

    result.skills.push({
      id,
      name,
      description: description.slice(0, MAX_SKILL_DESCRIPTION_LENGTH),
      type: "active",
      target,
      maxLevel: 5,
      cost: { resource, amount: costAmount },
      cooldownTurns,
      damageMultiplier,
      effects,
      trainable: true,
    });
    knownSkillIds.add(id);
  }

  if (result.skills.length > 0) {
    result.initialSkills = result.skills.slice(0, Math.min(2, result.skills.length)).map((s) => ({ skillId: s.id, level: 1 }));
  }

  return result;
}

export async function generateSkills(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedSkills> {
  const count = clampCount(options.count, DEFAULT_SKILL_COUNT, MAX_SKILL_COUNT);
  const call = await callGenerationModel(
    options.config,
    buildSkillPrompt(options.world, count),
    options.world.id,
    "生成技能",
    options.signal,
  );
  const normalized = normalizeGeneratedSkills(call.payload, options.world, count);
  await appendGenerationNormalization(call.logId, `技能规范化：采用 ${normalized.skills.length} 个（初始技能 ${normalized.initialSkills.length} 个）。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

export function buildEndingPrompt(world: WorldDefinition): { system: string; user: string } {
  const questLines = world.quests.map((q) => `- ${q.id} | ${q.title} (${q.type})`).join("\n");
  const mainQuest = world.quests.find((q) => q.type === "main") ?? world.quests[0];

  return {
    system: "你是资深 TRPG 剧情结局策划。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      "【已有任务】",
      questLines || "（无任务）",
      "",
      `【结局要求】请设计 ${MIN_ENDINGS}-${MAX_ENDINGS} 个结局，包含至少 1 个胜利结局（isGoodEnding: true）和 1 个其它结局，要求：`,
      "1. id 唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 ending- 前缀）；",
      `2. name 不超过 ${MAX_ENDING_NAME_LENGTH} 字；description 不超过 ${MAX_ENDING_DESCRIPTION_LENGTH} 字，交代终局尾声；`,
      "3. isGoodEnding: 布尔值；",
      `4. conditions: 触发条件数组，推荐引用已有主线任务（如 questStatus 条件，questId: "${mainQuest?.id ?? 'quest-1'}", status: "completed"）；`,
      "",
      "【输出格式】只输出：",
      `{"endings":[{"id":"ending-victory","name":"新黎明","description":"完成了所有嘱托，迎来了晨曦。","isGoodEnding":true,"conditions":[{"kind":"questStatus","questId":"${mainQuest?.id ?? 'quest-1'}","status":"completed"}]}]}`,
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

export function normalizeGeneratedEndings(raw: unknown, world: WorldDefinition): GeneratedEndings {
  const result: GeneratedEndings = { endings: [], endingConditions: [], dropped: [], notes: [] };
  const endingsRaw = asArray(asRecord(raw).endings);
  const knownEndingIds = new Set(world.endings.map((e) => e.id));
  const questIds = new Set(world.quests.map((q) => q.id));
  const fallbackQuestId = world.quests[0]?.id;

  for (const entry of endingsRaw) {
    if (result.endings.length >= MAX_ENDINGS) break;
    const ending = asRecord(entry);
    const id = text(ending.id);
    const name = text(ending.name);
    const description = text(ending.description);

    if (!id || !LOCATION_ID_RE.test(id)) {
      result.dropped.push(`结局 ID 格式非法：${id || "(空)"}`);
      continue;
    }
    if (knownEndingIds.has(id)) {
      result.dropped.push(`结局 ID 重复：${id}`);
      continue;
    }
    if (!name) {
      result.dropped.push(`结局「${id}」缺少名称`);
      continue;
    }

    const isGoodEnding = Boolean(ending.isGoodEnding);
    const conditions: RuleCondition[] = [];
    for (const condEntry of asArray(ending.conditions)) {
      const cond = asRecord(condEntry);
      const kind = text(cond.kind);
      if (kind === "questStatus") {
        const qId = text(cond.questId);
        const targetQ = questIds.has(qId) ? qId : fallbackQuestId;
        if (targetQ) {
          conditions.push({ kind: "questStatus", questId: targetQ, status: "completed" });
        }
      } else if (kind === "atLocation") {
        const locId = text(cond.locationId);
        if (world.locations.some((l) => l.id === locId)) {
          conditions.push({ kind: "atLocation", entityId: "player", locationId: locId });
        }
      }
    }
    if (conditions.length === 0 && fallbackQuestId) {
      conditions.push({ kind: "questStatus", questId: fallbackQuestId, status: "completed" });
    }

    result.endings.push({
      id,
      name,
      description: description.slice(0, MAX_ENDING_DESCRIPTION_LENGTH),
      isGoodEnding,
    });
    result.endingConditions.push({
      endingId: id,
      conditions,
    });
    knownEndingIds.add(id);
  }
  return result;
}

export async function generateEndings(options: {
  world: WorldDefinition;
  config: AiConfig;
  signal?: AbortSignal;
}): Promise<GeneratedEndings> {
  const call = await callGenerationModel(
    options.config,
    buildEndingPrompt(options.world),
    options.world.id,
    "生成结局",
    options.signal,
  );
  const normalized = normalizeGeneratedEndings(call.payload, options.world);
  await appendGenerationNormalization(call.logId, `结局规范化：采用 ${normalized.endings.length} 个。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}

export function buildWeeklyQuestPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const locLines = world.locations.slice(0, 10).map((l) => `${l.id} (${l.name})`).join(", ");
  const npcLines = (world.npcs ?? []).slice(0, 10).map((n) => `${n.id} (${n.name})`).join(", ");
  const itemLines = world.items.slice(0, 10).map((i) => `${i.id} (${i.name})`).join(", ");

  return {
    system: "你是资深 TRPG 周常任务模板设计师。只输出 JSON 对象，不要解释、寒暄或 Markdown 代码块。",
    user: [
      "【世界设定】",
      worldBrief(world),
      "",
      `【可用地点】${locLines || "无"}`,
      `【可用人物】${npcLines || "无"}`,
      `【可用物品】${itemLines || "无"}`,
      "",
      `【周任务要求】请设计 ${count} 个周常任务候选模板（作为每周循环抽取的轮替任务池），要求：`,
      "1. id 唯一且符合 3-64 位小写字母/数字/连字符/下划线（建议 weekly- 前缀）；",
      "2. title 与 description 贴合世界日常委托或巡逻事件；",
      `3. objectives：目标数组，包含 objectiveId、description、type（${OBJECTIVE_TYPES.join("/")}）、targetId（引用上述真实 ID；**kill 必须给出要击杀的 NPC id**）与 required 数量（${OBJECTIVE_REQUIRED_MIN}-${MAX_WEEKLY_OBJECTIVE_REQUIRED} 整数）；`,
      `4. rewards：experience（0-${MAX_QUEST_EXPERIENCE}）与 gold（0-${MAX_QUEST_GOLD}）；`,
      "",
      "【输出格式】只输出：",
      '{"weeklyQuests":[{"id":"weekly-patrol","title":"日常巡查","description":"每周巡检周边区域的安全","objectives":[{"objectiveId":"obj-1","description":"巡查目标区域","type":"reach","targetId":"loc-xxx","required":1}],"rewards":{"experience":150,"gold":80}}]}',
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

export function normalizeGeneratedWeeklyQuests(raw: unknown, world: WorldDefinition, limit: number): GeneratedWeeklyQuests {
  const result: GeneratedWeeklyQuests = { weeklyQuests: [], dropped: [], notes: [] };
  const weeklyRaw = asArray(asRecord(raw).weeklyQuests);
  const knownIds = new Set((world.weeklyQuestPool ?? []).map((w) => w.id));
  const locationIds = new Set(world.locations.map((l) => l.id));
  const npcIds = new Set((world.npcs ?? []).map((n) => n.id));
  const itemIds = new Set(world.items.map((i) => i.id));
  const currencyId = world.currencies[0]?.id ?? "gold";

  for (const entry of weeklyRaw) {
    if (result.weeklyQuests.length >= limit) break;
    const wq = asRecord(entry);
    const id = text(wq.id);
    const title = text(wq.title);
    const description = text(wq.description);

    if (!id || !LOCATION_ID_RE.test(id)) {
      result.dropped.push(`周常任务 ID 格式非法：${id || "(空)"}`);
      continue;
    }
    if (knownIds.has(id)) {
      result.dropped.push(`周常任务 ID 重复：${id}`);
      continue;
    }
    if (!title) {
      result.dropped.push(`周常任务「${id}」缺少标题`);
      continue;
    }

    const objectives: ObjectiveDefinition[] = [];
    for (const objEntry of asArray(wq.objectives)) {
      const obj = asRecord(objEntry);
      const objectiveId = text(obj.objectiveId) || `obj-${objectives.length + 1}`;
      const objType = text(obj.type);
      const targetId = text(obj.targetId);

      const isValid =
        objType === "reach" ? locationIds.has(targetId) :
        objType === "talk" ? npcIds.has(targetId) :
        objType === "collect" ? itemIds.has(targetId) :
        objType === "kill" ? npcIds.has(targetId) : false;

      // B5：kill 目标必填且须指向存在的 NPC；其余类型 targetId 无效即丢弃
      if (!isValid) {
        result.dropped.push(`周常任务「${title}」目标 targetId 无效或不存在：${targetId}`);
        continue;
      }

      objectives.push({
        objectiveId,
        description: text(obj.description).slice(0, MAX_OBJECTIVE_DESCRIPTION_LENGTH) || "周常任务目标",
        type: (objType as ObjectiveDefinition["type"]) || "reach",
        targetId: targetId || undefined,
        required: Math.max(OBJECTIVE_REQUIRED_MIN, Math.min(MAX_WEEKLY_OBJECTIVE_REQUIRED, Math.floor(Number(obj.required) || 1))),
      });
    }

    if (objectives.length === 0) {
      const firstLoc = world.locations[0]?.id;
      if (firstLoc) {
        objectives.push({
          objectiveId: "obj-1",
          description: "巡视主要地点",
          type: "reach",
          targetId: firstLoc,
          required: 1,
        });
      }
    }

    const rewardsRaw = asRecord(wq.rewards);
    const currenciesRaw = asRecord(rewardsRaw.currencies);
    const gold = Math.max(0, Math.min(MAX_QUEST_GOLD, Math.floor(Number(rewardsRaw.gold ?? currenciesRaw[currencyId]) || 50)));
    const experience = Math.max(0, Math.min(MAX_QUEST_EXPERIENCE, Math.floor(Number(rewardsRaw.experience) || 100)));

    result.weeklyQuests.push({
      id,
      title: title.slice(0, MAX_QUEST_TITLE_LENGTH),
      description: description.slice(0, MAX_QUEST_DESCRIPTION_LENGTH),
      objectives,
      rewards: {
        experience,
        currencies: gold > 0 ? { [currencyId]: gold } : {},
      },
    });
    knownIds.add(id);
  }
  return result;
}

export async function generateWeeklyQuests(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedWeeklyQuests> {
  const count = clampCount(options.count, DEFAULT_WEEKLY_QUEST_COUNT, MAX_WEEKLY_QUEST_COUNT);
  const call = await callGenerationModel(
    options.config,
    buildWeeklyQuestPrompt(options.world, count),
    options.world.id,
    "生成周常任务池",
    options.signal,
  );
  const normalized = normalizeGeneratedWeeklyQuests(call.payload, options.world, count);
  await appendGenerationNormalization(call.logId, `周常任务规范化：采用 ${normalized.weeklyQuests.length} 条模板。`, normalized.notes, normalized.dropped);
  return { ...normalized, usage: call.usage };
}


export interface QuickWorldParams {
  /** 作者的一句话/一段设定（可长可短，直接作为创作输入） */
  brief: string;
  /** 目标世界（通常是新建的空世界；已有内容会被覆盖基本/世界观，地点/NPC/任务为追加） */
  base: WorldDefinition;
  config: AiConfig;
  locationCount?: number;
  npcCount?: number;
  questCount?: number;
  itemCount?: number;
  skillCount?: number;
  includeEndings?: boolean;
  weeklyQuestCount?: number;
  signal?: AbortSignal;
  onProgress?: (stage: string) => void;
}

export interface QuickWorldResult {
  /** 生成好的世界草稿（调用方负责保存；未保存前只在编辑器草稿里） */
  world: WorldDefinition;
  /** 每步结果摘要（UI 逐步展示） */
  steps: string[];
  dropped: string[];
  notes: string[];
  /** 四步调用的 token 合计 */
  usage: TokenUsage;
}

/**
 * 快捷建世界：一次编排四步——基本与世界观 → 地点与路线 → NPC 名册 → 任务。
 *
 * 为什么分四步而不是一次让 AI 全吐出来：单次响应塞进四个领域容易超出输出上限并被截断，
 * 且后一步需要前一步的产物（地点 id 给任务、地点给 NPC 定位），分步才能保证引用真实存在。
 * 任何一步失败都会抛出（已生成的部分不会写入世界，因为修改只发生在返回的对象上）。
 */
export async function generateWorldFromBrief(params: QuickWorldParams): Promise<QuickWorldResult> {
  const dropped: string[] = [];
  const notes: string[] = [];
  const steps: string[] = [];
  const usage: TokenUsage = {};
  const accumulate = (part?: TokenUsage): void => {
    if (!part) return;
    usage.promptTokens = (usage.promptTokens ?? 0) + (part.promptTokens ?? 0);
    usage.completionTokens = (usage.completionTokens ?? 0) + (part.completionTokens ?? 0);
    usage.cachedReadTokens = (usage.cachedReadTokens ?? 0) + (part.cachedReadTokens ?? 0);
    usage.cachedWriteTokens = (usage.cachedWriteTokens ?? 0) + (part.cachedWriteTokens ?? 0);
  };

  params.onProgress?.("梳理世界观与剧情骨架");
  // 1) 基本资料与世界观
  const skeleton = await generateWorldSkeleton({
    brief: params.brief,
    base: params.base,
    config: params.config,
    signal: params.signal,
  });
  accumulate(skeleton.usage);
  dropped.push(...skeleton.dropped);
  notes.push(...skeleton.notes);
  steps.push(`① 世界设定：${skeleton.patch.name || params.base.name}`);
  let working: WorldDefinition = {
    ...params.base,
    ...skeleton.patch,
    // B5：作者已有的 lore 内容优先，AI 骨架只填补空白（修正 skeleton.patch 覆盖作者设定的展开顺序）
    lore: {
      history: params.base.lore.history.length ? [...params.base.lore.history] : skeleton.patch.lore.history,
      naturalLaws: params.base.lore.naturalLaws.length ? [...params.base.lore.naturalLaws] : skeleton.patch.lore.naturalLaws,
      techLevel: params.base.lore.techLevel.trim() ? params.base.lore.techLevel : skeleton.patch.lore.techLevel,
      supernaturalRules: params.base.lore.supernaturalRules.length ? [...params.base.lore.supernaturalRules] : skeleton.patch.lore.supernaturalRules,
    },
    updatedAt: Date.now(),
  };

  params.onProgress?.("连接地点与旅行路线");
  // 2) 地点与路线
  const locations = await generateLocations({
    world: working,
    config: params.config,
    count: params.locationCount,
    signal: params.signal,
  });
  accumulate(locations.usage);
  dropped.push(...locations.dropped);
  notes.push(...locations.notes);
  steps.push(`② 地点：采用 ${locations.locations.length} 个 · 路线 ${locations.connections.length} 条`);
  working = {
    ...working,
    locations: [...working.locations, ...locations.locations],
    connections: [...working.connections, ...locations.connections],
  };

  params.onProgress?.("安置人物与初始关系");
  // 3) NPC 名册（必须落在已有地点上）
  const npcs = await generateNpcs({
    world: working,
    config: params.config,
    count: params.npcCount,
    signal: params.signal,
  });
  accumulate(npcs.usage);
  dropped.push(...npcs.dropped);
  notes.push(...npcs.notes);
  steps.push(`③ NPC：采用 ${npcs.npcs.length} 个`);
  working = { ...working, npcs: [...(working.npcs ?? []), ...npcs.npcs] };

  // 4) 物品与装备
  const shouldGenItems = params.itemCount !== undefined ? params.itemCount > 0 : false;
  if (shouldGenItems) {
    params.onProgress?.("锻造世界特色物品与装备");
    const items = await generateItems({
      world: working,
      config: params.config,
      count: params.itemCount,
      signal: params.signal,
    });
    accumulate(items.usage);
    dropped.push(...items.dropped);
    notes.push(...items.notes);
    steps.push(`④ 物品：采用 ${items.items.length} 件`);
    working = { ...working, items: [...working.items, ...items.items] };
  }

  params.onProgress?.("编排任务并检查引用");
  // 5) 任务（目标必须引用真实地点/NPC/物品）
  const quests = await generateQuests({
    world: working,
    config: params.config,
    count: params.questCount,
    signal: params.signal,
  });
  accumulate(quests.usage);
  dropped.push(...quests.dropped);
  notes.push(...quests.notes);
  const questStepNum = shouldGenItems ? "⑤" : "④";
  steps.push(`${questStepNum} 任务：采用 ${quests.quests.length} 条`);
  working = { ...working, quests: [...working.quests, ...quests.quests] };

  // 6) 技能库与初始技能
  const shouldGenSkills = params.skillCount !== undefined ? params.skillCount > 0 : false;
  if (shouldGenSkills) {
    params.onProgress?.("设计世界技能与特技库");
    const skills = await generateSkills({
      world: working,
      config: params.config,
      count: params.skillCount,
      signal: params.signal,
    });
    accumulate(skills.usage);
    dropped.push(...skills.dropped);
    notes.push(...skills.notes);
    steps.push(`⑥ 技能：采用 ${skills.skills.length} 个（初始技能 ${skills.initialSkills.length} 个）`);
    working = {
      ...working,
      skills: [...working.skills, ...skills.skills],
      initialSkills: [...(working.initialSkills ?? []), ...skills.initialSkills],
    };
  }

  // 7) 结局与判定规则
  const shouldGenEndings = Boolean(params.includeEndings);
  if (shouldGenEndings) {
    params.onProgress?.("构思剧情结局与判定条件");
    const endings = await generateEndings({
      world: working,
      config: params.config,
      signal: params.signal,
    });
    accumulate(endings.usage);
    dropped.push(...endings.dropped);
    notes.push(...endings.notes);
    steps.push(`⑦ 结局：采用 ${endings.endings.length} 个结局`);
    working = {
      ...working,
      endings: [...working.endings, ...endings.endings],
      ruleset: {
        ...working.ruleset,
        endingConditions: [
          ...(working.ruleset.endingConditions ?? []),
          ...endings.endingConditions,
        ],
      },
    };
  }

  // 8) 周常任务候选池
  const shouldGenWeekly = params.weeklyQuestCount !== undefined ? params.weeklyQuestCount > 0 : false;
  if (shouldGenWeekly) {
    params.onProgress?.("配置周常轮替任务候选池");
    const weekly = await generateWeeklyQuests({
      world: working,
      config: params.config,
      count: params.weeklyQuestCount,
      signal: params.signal,
    });
    accumulate(weekly.usage);
    dropped.push(...weekly.dropped);
    notes.push(...weekly.notes);
    steps.push(`⑧ 周常任务：采用 ${weekly.weeklyQuests.length} 条模板`);
    working = {
      ...working,
      weeklyQuestPool: [...(working.weeklyQuestPool ?? []), ...weekly.weeklyQuests],
    };
  }

  return { world: working, steps, dropped, notes, usage };
}

/** AI 设定只形成候选稿：限制规模、拒绝重复节点、只接受真实任务引用。 */
export function normalizeWorldStory(raw: unknown, world: WorldDefinition, notes: string[] = []): WorldStory | undefined {
  const item = asRecord(raw);
  const premise = text(item.premise).slice(0, 600);
  const centralConflict = text(item.centralConflict).slice(0, 600);
  if (!premise && !centralConflict) return undefined;
  const ids = new Set<string>();
  const quests = new Set(world.quests.map((quest) => quest.id));
  const milestones: WorldStory["milestones"] = [];
  for (const rawBeat of asArray(item.milestones).slice(0, 8)) {
    const beat = asRecord(rawBeat);
    const id = text(beat.id) || `beat-${milestones.length + 1}`;
    if (!LOCATION_ID_RE.test(id) || ids.has(id) || !text(beat.title) || !text(beat.situation)) {
      notes.push("已忽略缺少标题、局势或 ID 重复的剧情节点");
      continue;
    }
    ids.add(id);
    const questId = text(beat.questId);
    if (questId && !quests.has(questId)) notes.push(`剧情节点「${text(beat.title)}」的任务引用不存在，已忽略引用`);
    milestones.push({ id, title: text(beat.title).slice(0, 60), situation: text(beat.situation).slice(0, 600), ...(quests.has(questId) ? { questId } : {}) });
  }
  return {
    premise,
    centralConflict,
    canon: [...new Set(asArray(item.canon).map(text).filter(Boolean))].slice(0, 12).map((entry) => entry.slice(0, 300)),
    milestones,
    divergencePolicy: text(item.divergencePolicy).slice(0, 600) || "玩家可以拒绝、绕路、倒戈；依据已发生的行动推进后果，不强行回归预设路线。",
  };
}

/** 补全仅填空白，保留作者已有事实；返回新对象，等待作者审阅。 */
export function mergeWorldCompletion(base: WorldDefinition, generated: GeneratedSkeleton): WorldDefinition {
  const patch = generated.patch;
  const existingStory = base.story;
  const generatedStory = patch.story;
  const story = existingStory ? {
    ...existingStory,
    premise: existingStory.premise.trim() ? existingStory.premise : generatedStory?.premise ?? "",
    centralConflict: existingStory.centralConflict.trim() ? existingStory.centralConflict : generatedStory?.centralConflict ?? "",
    canon: existingStory.canon.length ? [...existingStory.canon] : [...(generatedStory?.canon ?? [])],
    milestones: existingStory.milestones.length ? existingStory.milestones.map((beat) => ({ ...beat })) : (generatedStory?.milestones ?? []).map((beat) => ({ ...beat })),
    divergencePolicy: existingStory.divergencePolicy?.trim() ? existingStory.divergencePolicy : generatedStory?.divergencePolicy,
  } : generatedStory;
  return {
    ...base,
    name: base.name.trim() && base.name !== "未命名世界" ? base.name : patch.name,
    description: base.description.trim() ? base.description : patch.description,
    era: base.era.trim() ? base.era : patch.era,
    geography: base.geography.trim() ? base.geography : patch.geography,
    socialStructure: base.socialStructure.trim() ? base.socialStructure : patch.socialStructure,
    lore: {
      history: base.lore.history.length ? [...base.lore.history] : [...patch.lore.history],
      naturalLaws: base.lore.naturalLaws.length ? [...base.lore.naturalLaws] : [...patch.lore.naturalLaws],
      techLevel: base.lore.techLevel.trim() ? base.lore.techLevel : patch.lore.techLevel,
      supernaturalRules: base.lore.supernaturalRules.length ? [...base.lore.supernaturalRules] : [...patch.lore.supernaturalRules],
    },
    story,
  };
}

export async function completeWorldLore(options: {
  world: WorldDefinition;
  brief?: string;
  config: AiConfig;
  signal?: AbortSignal;
}): Promise<{ world: WorldDefinition; notes: string[]; dropped: string[] }> {
  const prompt = buildWorldPrompt(`请补全下面世界的空白设定与剧情骨架。已有设定属于作者确认的事实，不能推翻或替换。\n${worldBrief(options.world)}\n作者补充：${options.brief?.trim() || "保持原有题材与风格"}`);
  const call = await callGenerationModel(options.config, prompt, options.world.id, "补全世界观与剧情骨架", options.signal);
  const result = normalizeWorldSkeleton(call.payload, options.world);
  await appendGenerationNormalization(call.logId, `世界观补全规范化：故事骨架 ${result.patch.story ? "通过" : "未提供"}；保留作者已填设定。`, result.notes, result.dropped);
  return { world: mergeWorldCompletion(options.world, result), notes: result.notes, dropped: result.dropped };
}
