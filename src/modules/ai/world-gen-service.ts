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
import type { LocationConnection, LocationDefinition, NpcDefinition, WorldDefinition } from "@/types";
import { aiConfigsRepository } from "@/db/repositories/ai-configs-repository";
import { createAdapter } from "./providers/adapter-registry";
import { managedChat } from "./request-manager";
import { cacheParamsFor } from "./cache-manager";
import { resolveApiKey } from "./secure-config";
import { extractJsonPayload } from "./output-schema";
import { toAiError } from "./error-classifier";
import { writeRequestLog } from "./request-log";

/** 生成调用的日志标记（用量面板里可按 promptVersion 区分世界生成与叙事生成） */
export const WORLD_GEN_PROMPT_VERSION = "world-gen-v1";
export const WORLD_GEN_TURN_ID = "world-gen";

const LOCATION_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const LOCATION_TYPES: ReadonlySet<string> = new Set(["town", "wilderness", "dungeon", "interior", "special"]);
const MAX_LOCATION_NAME_LENGTH = 30;
const MAX_LOCATION_DESCRIPTION_LENGTH = 400;
const MAX_TRAVEL_MINUTES = 1440;
const MAX_NPC_NAME_LENGTH = 20;
const MAX_NPC_DESCRIPTION_LENGTH = 200;

export const DEFAULT_LOCATION_COUNT = 5;
export const MAX_LOCATION_COUNT = 12;
export const DEFAULT_NPC_COUNT = 6;
export const MAX_NPC_COUNT = 16;

/** 生成请求的输出上限（比叙事宽松一些：一次要给多个条目） */
const GENERATION_MAX_TOKENS = 4000;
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

/** 解析可用的 AI 配置：世界专属优先 → 全局配置 → 任意配置；都没有则给出可执行提示 */
export async function resolveGenerationConfig(worldId?: string): Promise<AiConfig> {
  const candidates: AiConfig[] = [];
  if (worldId) candidates.push(...(await aiConfigsRepository.listForWorld(worldId)));
  candidates.push(...(await aiConfigsRepository.globalConfigs()));
  if (candidates.length === 0) candidates.push(...(await aiConfigsRepository.getAll()));
  const config = candidates[0];
  if (!config) {
    throw new Error("尚未配置 AI 模型：请先到「AI 设置」添加一个 OpenAI 兼容配置（含密钥与模型名），再回来生成。");
  }
  if (!resolveApiKey(config)) {
    throw new Error(`AI 配置「${config.modelName}」没有可用密钥：请到「AI 设置」重新填写密钥（仅存于 IndexedDB 与会话内存）。`);
  }
  return config;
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
    system: "你是资深 TRPG 世界设定师。你只输出 JSON 对象，不输出解释、寒暄或 Markdown 代码块以外的任何文字。",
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
      '{"locations":[{"id":"loc-xxx","name":"…","description":"…","type":"town","dangerLevel":3,"discoveredByDefault":false,"connectFromId":"loc-yyy","travelMinutes":20}]}',
    ].join("\n"),
  };
}

export function buildNpcPrompt(world: WorldDefinition, count: number): { system: string; user: string } {
  const factionBrief = world.factions.length > 0
    ? world.factions.map((f) => `- ${f.id} | ${f.name}`).join("\n")
    : "（无阵营，factionId 一律省略）";
  const existingNpcs = (world.npcs ?? []).map((n) => n.name).filter(Boolean);
  return {
    system: "你是资深 TRPG 角色设计师。你只输出 JSON 对象，不输出解释、寒暄或 Markdown 代码块以外的任何文字。",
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
      "6. 严格贴合世界设定：人物要体现该时代的社会结构与生存处境，不要出现设定里不存在的科技或魔法。",
      "",
      "【输出格式】只输出：",
      '{"npcs":[{"id":"npc-xxx","name":"…","description":"…","locationId":"loc-yyy","level":2}]}',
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
 * 丢弃项与原因逐条返回；连接一律指向「已有地点 ∪ 本次已接受地点」，杜绝孤立地点。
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

  for (const entry of entries.slice(0, limit)) {
    const item = asRecord(entry);
    const id = text(item.id);
    const name = text(item.name);
    const description = text(item.description);
    const type = text(item.type);
    const danger = Number(item.dangerLevel);

    if (!LOCATION_ID_RE.test(id)) {
      result.dropped.push(`地点 id 非法：${id || "(空)"}`);
      continue;
    }
    if (knownLocationIds.has(id)) {
      result.dropped.push(`地点 id 与已有/本次生成重复：${id}`);
      continue;
    }
    if (!name) {
      result.dropped.push(`地点「${id}」缺少名称`);
      continue;
    }
    if (name.length > MAX_LOCATION_NAME_LENGTH) {
      result.dropped.push(`地点「${name}」名称过长（>${MAX_LOCATION_NAME_LENGTH} 字）`);
      continue;
    }
    if (description.length > MAX_LOCATION_DESCRIPTION_LENGTH) {
      result.dropped.push(`地点「${name}」描述过长（>${MAX_LOCATION_DESCRIPTION_LENGTH} 字）`);
      continue;
    }
    if (!LOCATION_TYPES.has(type)) {
      result.dropped.push(`地点「${name}」类型非法：${type || "(空)"}`);
      continue;
    }

    const fromId = text(item.connectFromId);
    const needsConnection = knownLocationIds.size > 0;
    if (needsConnection) {
      if (!fromId) {
        result.dropped.push(`地点「${name}」缺少连接起点（connectFromId），已丢弃以免成为孤立地点`);
        continue;
      }
      if (fromId === id || !knownLocationIds.has(fromId)) {
        result.dropped.push(`地点「${name}」的连接起点不存在或指向自身：${fromId}`);
        continue;
      }
    }

    const location: LocationDefinition = {
      id,
      name,
      description,
      type: type as LocationDefinition["type"],
      dangerLevel: Number.isFinite(danger) ? Math.min(10, Math.max(0, Math.floor(danger))) : 1,
      discoveredByDefault: item.discoveredByDefault === true,
    };
    result.locations.push(location);
    knownLocationIds.add(id);

    if (needsConnection && fromId) {
      const minutesRaw = Number(item.travelMinutes);
      const minutes = Number.isFinite(minutesRaw) ? Math.min(MAX_TRAVEL_MINUTES, Math.max(1, Math.floor(minutesRaw))) : 15;
      const pair = `${fromId}->${id}`;
      if (!knownConnectionPairs.has(pair)) {
        knownConnectionPairs.add(pair);
        result.connections.push({
          id: `conn-${fromId}-${id}`,
          fromId,
          toId: id,
          travelMinutes: minutes,
          bidirectional: true,
        });
      }
    }
  }

  // 开局起点兜底：作者/AI 都没标 discoveredByDefault 时，把第一个地点设为起点（否则无法开局）
  if (result.locations.length > 0 && !result.locations.some((l) => l.discoveredByDefault)) {
    result.locations[0].discoveredByDefault = true;
    result.notes.push(`已把「${result.locations[0].name}」设为默认发现（开局起点）`);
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

    result.npcs.push(npc);
    knownNpcIds.add(id);
  }
  return result;
}

interface GenerationCallResult {
  payload: unknown;
  usage?: TokenUsage;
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
  try {
    const response = await managedChat(
      adapter,
      {
        model: config.modelName,
        messages: [
          { role: "system", content: prompt.system },
          { role: "user", content: prompt.user },
        ],
        temperature: Math.min(GENERATION_TEMPERATURE, config.temperature ?? GENERATION_TEMPERATURE),
        topP: config.topP,
        maxTokens: config.maxOutputTokens && config.maxOutputTokens > 0 ? Math.max(config.maxOutputTokens, GENERATION_MAX_TOKENS) : GENERATION_MAX_TOKENS,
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

    // 先解析再记成功日志：否则「返回不可解析内容」会同时留下成功与失败两条日志（同一次调用记两笔）
    let payload: unknown;
    try {
      payload = JSON.parse(extractJsonPayload(response.content));
    } catch {
      throw new Error(`${label}失败：AI 返回的不是有效 JSON（可重试一次，或换用 JSON 模式支持更好的模型）`);
    }

    await writeRequestLog({
      worldId,
      timelineId: "world-gen",
      turnId: WORLD_GEN_TURN_ID,
      providerId: config.providerName,
      modelName: config.modelName,
      promptVersion: WORLD_GEN_PROMPT_VERSION,
      usage: response.usage ?? {},
      durationMs: Date.now() - startedAt,
      status: "success",
      retryCount: response.retryCount,
      errorMessageSanitized: undefined,
    });
    return { payload, usage: response.usage };
  } catch (error) {
    const aiError = toAiError(error, resolveApiKey(config) || undefined);
    await writeRequestLog({
      worldId,
      timelineId: "world-gen",
      turnId: WORLD_GEN_TURN_ID,
      providerId: config.providerName,
      modelName: config.modelName,
      promptVersion: WORLD_GEN_PROMPT_VERSION,
      usage: {},
      durationMs: Date.now() - startedAt,
      status: aiError.type === "aborted" ? "aborted" : aiError.type === "timeout" ? "timeout" : "error",
      retryCount: 0,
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
  const { payload, usage } = await callGenerationModel(
    options.config,
    buildLocationPrompt(options.world, count),
    options.world.id,
    "生成地点",
    options.signal,
  );
  return { ...normalizeGeneratedLocations(payload, options.world, count), usage };
}

/** 生成 NPC 名册（必须落在已有地点上） */
export async function generateNpcs(options: {
  world: WorldDefinition;
  config: AiConfig;
  count?: number;
  signal?: AbortSignal;
}): Promise<GeneratedNpcs> {
  const count = clampCount(options.count, DEFAULT_NPC_COUNT, MAX_NPC_COUNT);
  const { payload, usage } = await callGenerationModel(
    options.config,
    buildNpcPrompt(options.world, count),
    options.world.id,
    "生成 NPC",
    options.signal,
  );
  return { ...normalizeGeneratedNpcs(payload, options.world, count), usage };
}
