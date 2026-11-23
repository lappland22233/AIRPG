/**
 * SaveFile 九步校验：
 * 1. JSON 可解析
 * 2. 顶层结构与 formatVersion（必要时迁移）
 * 3. 必需区块存在且类型正确
 * 4. checksum 完整性校验
 * 5. 世界定义业务校验
 * 6. 事件链完整性（seq 连续、ID 唯一、时间线归属）
 * 7. 记忆/摘要引用事件存在
 * 8. 权威状态可反序列化且内部一致
 * 9. 事件载荷 Schema 校验 + 内存试重放（P1-2：畸形载荷不得等到导入后的 load() 才炸）
 */

import type { GameEvent } from "@/types/events";
import type { Checksum, ImportValidation, SaveFile } from "@/types/save";
import { checksumTaggedOf, compareChecksums, isStoredChecksum } from "@/db/checksum";
import { mainTimelineId, roleplayTimelineId } from "@/db/repositories/timelines-repository";
import { validateWorld } from "@/modules/world";
import { applyEvents, createEmptyState, deserializeState } from "@/modules/engine/game-state";
import { instantiateQuests } from "@/modules/engine/quest-engine";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { validateAgainstSchema } from "@/modules/engine/schema-validator";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { migrateSave, SAVE_FORMAT_VERSION } from "./save-format";

export interface ValidateOutcome {
  validation: ImportValidation;
  save?: SaveFile;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function hasRoleplayRoster(events: GameEvent[]): boolean {
  const characterIds = new Set<string>();
  let playerCount = 0;
  for (const event of events) {
    if (event.type !== "CHARACTER_SPAWNED") continue;
    const character = event.payload?.character;
    if (event.turnId !== "startup" || event.seq !== characterIds.size + 1 || !isObject(character) ||
      typeof character.id !== "string" || characterIds.has(character.id) || (character.kind !== "player" && character.kind !== "npc")) {
      return false;
    }
    characterIds.add(character.id);
    if (character.kind === "player") playerCount += 1;
  }
  return playerCount === 1;
}

/**
 * 计算 SaveFile 的校验摘要（排除 checksum 字段本身），带算法标识。
 * 阶段一 P1-5：返回 `{ alg, value }`，使「降级环境写的 FNV 摘要」不会被
 * 有 `crypto.subtle` 的环境误判为篡改（改为 warning）。
 */
export async function computeSaveChecksum(save: SaveFile): Promise<Checksum> {
  const { checksum: _checksum, ...content } = save;
  return checksumTaggedOf(content);
}

export async function validateSaveFile(input: string | unknown): Promise<ValidateOutcome> {
  const errors: string[] = [];
  const warnings: string[] = [];

  // ---- 步骤 1：JSON 可解析 ----
  let raw: unknown;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch (error) {
      return { validation: { ok: false, errors: [`JSON 解析失败：${(error as Error).message}`], warnings } };
    }
  } else {
    raw = input;
  }
  if (!isObject(raw)) {
    return { validation: { ok: false, errors: ["存档内容必须是 JSON 对象"], warnings } };
  }

  // 校验签名针对文件收到时的原始内容。迁移会改写版本字段及插件数据结构，
  // 因此必须先验证旧文件，再对已验证内容做纯数据迁移。
  const sourceChecksum = isStoredChecksum(raw.checksum)
    ? await computeSaveChecksum(raw as unknown as SaveFile)
    : undefined;

  // ---- 步骤 2：顶层结构 + formatVersion + 迁移 ----
  if (raw.formatVersion === undefined) warnings.push("缺少 formatVersion，按遗留格式（0）迁移");
  const migrated = migrateSave(raw);
  if (!migrated.ok || !migrated.save) {
    return { validation: { ok: false, errors: [...errors, ...migrated.errors], warnings } };
  }
  if (migrated.applied.length > 0) warnings.push(`已应用迁移：${migrated.applied.join(", ")}`);
  const save = migrated.save as unknown as SaveFile;

  // ---- 步骤 3：必需区块存在且类型正确 ----
  const requiredArrays: Array<[keyof SaveFile, string]> = [
    ["timelines", "timelines"],
    ["events", "events"],
    ["memories", "memories"],
    ["summaries", "summaries"],
    ["snapshots", "snapshots"],
    ["narrativeHistory", "narrativeHistory"],
  ];
  for (const [key, label] of requiredArrays) {
    if (!Array.isArray(save[key])) errors.push(`缺少或类型错误：${label}（应为数组）`);
  }
  if (!isObject(save.world)) errors.push("缺少或类型错误：world");
  if (!isObject(save.gameState)) errors.push("缺少或类型错误：gameState");
  if (typeof save.activeTimelineId !== "string") errors.push("缺少或类型错误：activeTimelineId");
  if (!isStoredChecksum(save.checksum)) errors.push("缺少或类型错误：checksum");
  if (save.pluginData !== undefined && !isObject(save.pluginData)) errors.push("pluginData 必须是对象");
  if (errors.length > 0) return { validation: { ok: false, errors, warnings }, save: undefined };

  const events = save.events as GameEvent[];

  // ---- 步骤 4：checksum 校验 ----
  // 算法不同（如无 crypto.subtle 的降级环境导出的 FNV 摘要）时无法比对，
  // 降级为 warning：硬拒绝会让本来完好的存档在另一台机器上永远打不开。
  const checksumComparison = compareChecksums(sourceChecksum, raw.checksum);
  if (checksumComparison.algorithmMismatch) {
    warnings.push(
      `存档摘要算法为 ${checksumComparison.storedAlgorithm}，当前环境为 ${checksumComparison.actualAlgorithm}，已跳过摘要比对（其余结构校验仍然生效）`,
    );
  } else if (!checksumComparison.matches) {
    errors.push("校验摘要不匹配：文件可能被篡改或损坏");
  }

  // ---- 步骤 5：世界定义校验 ----
  const worldResult = validateWorld(save.world);
  if (!worldResult.ok) {
    for (const issue of worldResult.errors) errors.push(`世界定义：${issue.path} ${issue.message}`);
  }

  // ---- 步骤 6：事件链完整性 + 时间线归属 ----
  const timelineIds = new Set<string>();
  const roleplayTimelineIds = new Set<string>();
  for (const timeline of save.timelines) {
    if (!isObject(timeline) || typeof timeline.id !== "string") {
      errors.push("时间线记录缺少有效的 ID");
      continue;
    }
    timelineIds.add(timeline.id);
    if (timeline.mode === "roleplay") {
      roleplayTimelineIds.add(timeline.id);
      if (timeline.id === mainTimelineId(save.world.id)) errors.push("主时间线的玩法模式必须为规则冒险");
    } else if (timeline.mode !== undefined || timeline.id === roleplayTimelineId(save.world.id)) {
      errors.push(`时间线 ${timeline.id} 的玩法模式无效`);
    }
  }
  const byTimeline = new Map<string, GameEvent[]>();
  const roleplayEvents = new Map<string, GameEvent>();
  const eventIds = new Set<string>();
  let duplicateIds = 0;
  for (const event of events) {
    if (eventIds.has(event.id)) duplicateIds += 1;
    eventIds.add(event.id);
    if (!timelineIds.has(event.timelineId)) {
      errors.push(`事件 ${event.id} 引用了未声明的时间线 ${event.timelineId}`);
    }
    if (roleplayTimelineIds.has(event.timelineId)) {
      if (event.countsAsPlayerTurn !== false || !["CHARACTER_SPAWNED", "ROLEPLAY_TURN_RECORDED"].includes(event.type)) {
        errors.push(`纯角色扮演时间线包含规则事件 ${event.type}`);
      }
      if (event.type === "ROLEPLAY_TURN_RECORDED") roleplayEvents.set(event.id, event);
    } else if (event.type === "ROLEPLAY_TURN_RECORDED") {
      errors.push(`角色扮演事件 ${event.id} 引用了冒险时间线`);
    }
    const bucket = byTimeline.get(event.timelineId) ?? [];
    bucket.push(event);
    byTimeline.set(event.timelineId, bucket);
  }
  if (duplicateIds > 0) errors.push(`存在 ${duplicateIds} 个重复事件 ID`);
  for (const [timelineId, list] of byTimeline) {
    const sorted = [...list].sort((a, b) => a.seq - b.seq);
    let expectedSeq = 1;
    for (const event of sorted) {
      if (event.seq !== expectedSeq) {
        errors.push(`时间线 ${timelineId} 事件 seq 不连续：期望 ${expectedSeq}，得到 ${event.seq}`);
        expectedSeq = event.seq;
      }
      expectedSeq += 1;
    }
  }
  if (!timelineIds.has(save.activeTimelineId)) {
    errors.push(`activeTimelineId ${save.activeTimelineId} 不在时间线列表中`);
  }
  if (roleplayTimelineIds.size > 0) {
    for (const timelineId of roleplayTimelineIds) {
      const events = [...(byTimeline.get(timelineId) ?? [])].sort((a, b) => a.seq - b.seq);
      if (!hasRoleplayRoster(events)) errors.push(`纯角色扮演时间线 ${timelineId} 缺少有效的开场角色名册`);
    }
    for (const entry of save.narrativeHistory) {
      if (!isObject(entry) || typeof entry.timelineId !== "string" || !roleplayTimelineIds.has(entry.timelineId) || entry.turnId === "opening") continue;
      const [eventId] = Array.isArray(entry.eventIds) && entry.eventIds.length === 1 ? entry.eventIds : [];
      const event = typeof eventId === "string" ? roleplayEvents.get(eventId) : undefined;
      if (!event || event.timelineId !== entry.timelineId || event.seq !== entry.seq || event.turnId !== entry.turnId || event.payload?.playerMessage !== entry.playerMessage) {
        errors.push(`纯角色扮演叙事 ${entry.id} 缺少匹配的回合事件`);
      } else {
        roleplayEvents.delete(event.id);
      }
    }
    if (roleplayEvents.size > 0) errors.push(`${roleplayEvents.size} 个纯角色扮演回合缺少叙事记录`);
  }

  // ---- 步骤 7：记忆/摘要引用事件存在 ----
  for (const memory of save.memories) {
    for (const eventId of memory.sourceEventIds ?? []) {
      if (!eventIds.has(eventId)) {
        errors.push(`记忆 ${memory.id} 引用了不存在的事件 ${eventId}`);
        break;
      }
    }
  }
  for (const summary of save.summaries) {
    for (const eventId of summary.sourceEventIds ?? []) {
      if (!eventIds.has(eventId)) {
        errors.push(`摘要 ${summary.id} 引用了不存在的事件 ${eventId}`);
        break;
      }
    }
  }

  // ---- 步骤 8：权威状态可反序列化且内部一致 ----
  if (errors.length === 0) {
    try {
      const state = deserializeState(save.gameState, save.world, save.activeTimelineId);
      const report = runIntegrityCheck(state, events.filter((event) => event.timelineId === save.activeTimelineId),
        save.memories.filter((memory) => memory.timelineId === save.activeTimelineId));
      for (const problem of report.problems) {
        if (problem.severity === "error") errors.push(`状态完整性：${problem.code} ${problem.detail}`);
        else warnings.push(`状态完整性：${problem.code} ${problem.detail}`);
      }
    } catch (error) {
      errors.push(`状态反序列化失败：${(error as Error).message}`);
    }
  }

  // ---- 步骤 9：事件载荷 Schema 校验 + 内存试重放 ----
  // 修前只做「状态可反序列化」：畸形载荷（如 ITEM_ACQUIRED.quantity: "x"）能过校验，
  // 直到导入后的 load() 才抛错 → 世界永久打不开且已落库无法回滚。
  if (errors.length === 0) {
    let unknownTypes = 0;
    let reported = 0;
    for (const event of events) {
      const schema = eventTypeRegistry.schemaOf(event.type);
      if (!schema) {
        // 未登记类型 = 插件事件：未安装插件时归约层降级忽略，不算错误
        unknownTypes += 1;
        continue;
      }
      const check = validateAgainstSchema(event.payload, schema);
      if (!check.ok) {
        if (reported < 5) {
          errors.push(`事件 ${event.type}（seq ${event.seq}）载荷不合法：${check.errors.join("；")}`);
          reported += 1;
        }
      }
    }
    if (reported >= 5) errors.push("（更多载荷错误已省略）");
    if (unknownTypes > 0) {
      warnings.push(`${unknownTypes} 个事件类型未登记（可能来自未安装的插件），导入后将被忽略`);
    }
    if (errors.length === 0) {
      try {
        for (const timeline of save.timelines) {
          const replayState = createEmptyState(save.world, timeline.id);
          if (timeline.mode !== "roleplay") instantiateQuests(replayState);
          applyEvents(replayState, (byTimeline.get(timeline.id) ?? []).sort((a, b) => a.seq - b.seq));
          if (!byTimeline.has(timeline.id) && save.meta?.allTimelinesIncluded !== true) warnings.push(`时间线 ${timeline.id} 没有事件；旧版导出可能遗漏了其历史`);
        }
      } catch (error) {
        errors.push(`事件重放失败（导入后该世界将无法打开）：${(error as Error).message}`);
      }
    }
  }

  const preview = {
    worldName: save.world?.name ?? "(未知世界)",
    turnCount: Number(save.meta?.turnCount ?? save.gameState?.turnCount ?? 0),
    eventCount: events.length,
    timelineCount: save.timelines.length,
    formatVersion: Number(save.formatVersion ?? SAVE_FORMAT_VERSION),
  };

  return { validation: { ok: errors.length === 0, errors, warnings, preview }, save: errors.length === 0 ? save : undefined };
}
