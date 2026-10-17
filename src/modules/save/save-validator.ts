/**
 * SaveFile 八步校验：
 * 1. JSON 可解析
 * 2. 顶层结构与 formatVersion（必要时迁移）
 * 3. 必需区块存在且类型正确
 * 4. checksum 完整性校验
 * 5. 世界定义业务校验
 * 6. 事件链完整性（seq 连续、ID 唯一、时间线归属）
 * 7. 记忆/摘要引用事件存在
 * 8. 权威状态可反序列化且内部一致
 */

import type { GameEvent } from "@/types/events";
import type { ImportValidation, SaveFile } from "@/types/save";
import { checksumOf } from "@/db/checksum";
import { validateWorld } from "@/modules/world";
import { deserializeState } from "@/modules/engine/game-state";
import { runIntegrityCheck } from "@/modules/memory/consistency-checker";
import { migrateSave, SAVE_FORMAT_VERSION } from "./save-format";

export interface ValidateOutcome {
  validation: ImportValidation;
  save?: SaveFile;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** 计算 SaveFile 的校验摘要（排除 checksum 字段本身） */
export async function computeSaveChecksum(save: SaveFile): Promise<string> {
  const { checksum: _checksum, ...content } = save;
  return checksumOf(content);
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
  if (typeof save.checksum !== "string") errors.push("缺少或类型错误：checksum");
  if (errors.length > 0) return { validation: { ok: false, errors, warnings }, save: undefined };

  const events = save.events as GameEvent[];

  // ---- 步骤 4：checksum 校验 ----
  const expected = await computeSaveChecksum(save);
  const checksumMatch = expected === save.checksum;
  if (!checksumMatch) {
    errors.push("校验摘要不匹配：文件可能被篡改或损坏");
  }

  // ---- 步骤 5：世界定义校验 ----
  const worldResult = validateWorld(save.world);
  if (!worldResult.ok) {
    for (const issue of worldResult.errors) errors.push(`世界定义：${issue.path} ${issue.message}`);
  }

  // ---- 步骤 6：事件链完整性 + 时间线归属 ----
  const timelineIds = new Set(save.timelines.map((t) => t.id));
  const byTimeline = new Map<string, GameEvent[]>();
  const eventIds = new Set<string>();
  let duplicateIds = 0;
  for (const event of events) {
    if (eventIds.has(event.id)) duplicateIds += 1;
    eventIds.add(event.id);
    if (!timelineIds.has(event.timelineId)) {
      errors.push(`事件 ${event.id} 引用了未声明的时间线 ${event.timelineId}`);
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
      const report = runIntegrityCheck(state, events, save.memories);
      for (const problem of report.problems) {
        if (problem.severity === "error") errors.push(`状态完整性：${problem.code} ${problem.detail}`);
        else warnings.push(`状态完整性：${problem.code} ${problem.detail}`);
      }
    } catch (error) {
      errors.push(`状态反序列化失败：${(error as Error).message}`);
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
