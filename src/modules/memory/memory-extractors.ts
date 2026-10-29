/**
 * 核心记忆抽取器：从已提交事件抽取结构化长期记忆（L3）。
 * 抽取结果经冲突检查后写入；冲突时建立版本关系（superseded），不删除旧记录。
 */

import { uuid } from "@/db/uuid";
import type { EventId, GameEvent, Importance, MemoryRecordInput } from "@/types";

type Extractor = (event: GameEvent) => MemoryRecordInput[];

function memory(
  event: GameEvent,
  input: Omit<MemoryRecordInput, "sourceEventIds" | "validFrom">,
): MemoryRecordInput {
  return {
    ...input,
    sourceEventIds: [event.id as EventId],
    validFrom: event.occurredAt,
  };
}

/** 事件类型 → 重要性 → 记忆类别的映射表（核心抽取规则） */
const EXTRACTORS: Array<{ match: (e: GameEvent) => boolean; extract: Extractor }> = [
  {
    match: (e) => e.type === "PLAYER_INTENT_DECLARED",
    extract: (e) => [memory(e, {
      category: "story",
      subjectIds: [String(e.actorId ?? ""), ...e.targetIds].filter(Boolean),
      content: `玩家曾尝试：${String(e.payload.intent)}（仅为玩家意图，不表示行动成功）`,
      importance: 0.7,
      importanceLevel: "A",
      factKind: "certain",
      tags: ["玩家意图", "未判定"],
    })],
  },
  {
    // 角色死亡（S 级不可丢失）
    match: (e) => e.type === "CHARACTER_DIED",
    extract: (e) => [
      memory(e, {
        category: "death",
        subjectIds: [String(e.payload.characterId)],
        relatedEntityIds: [String(e.payload.locationId ?? "")].filter(Boolean),
        content: `${String(e.payload.characterId)} 已死亡（原因：${String(e.payload.cause ?? "未知")}）`,
        importance: 1,
        importanceLevel: "S",
        factKind: "certain",
        tags: ["死亡", "不可逆"],
      }),
    ],
  },
  {
    // 复活与死亡是同一个角色生命状态的不同版本，保留原死亡事件作为历史。
    match: (e) => e.type === "CHARACTER_REVIVED",
    extract: (e) => [
      memory(e, {
        category: "death",
        subjectIds: [String(e.payload.characterId)],
        content: `${String(e.payload.characterId)} 已复活，目前存活`,
        importance: 1,
        importanceLevel: "S",
        factKind: "certain",
        tags: ["复活", "存活"],
      }),
    ],
  },
  {
    // 任务完成/失败（S 级）
    match: (e) => e.type === "QUEST_COMPLETED" || e.type === "QUEST_FAILED",
    extract: (e) => [
      memory(e, {
        category: "quest",
        subjectIds: [String(e.payload.questId)],
        content: `任务 ${String(e.payload.questId)} ${e.type === "QUEST_COMPLETED" ? "已完成" : "已失败"}`,
        importance: e.type === "QUEST_COMPLETED" ? 0.95 : 0.9,
        importanceLevel: "S",
        factKind: "certain",
        tags: ["任务", e.type === "QUEST_COMPLETED" ? "完成" : "失败"],
      }),
    ],
  },
  {
    // 承诺（S 级不可丢失）
    match: (e) => e.type === "PROMISE_MADE" || e.type === "PROMISE_FULFILLED" || e.type === "PROMISE_BROKEN",
    extract: (e) => [
      memory(e, {
        category: "promise",
        subjectIds: [String(e.payload.npcId ?? ""), String(e.payload.promiseId)].filter(Boolean),
        content:
          e.type === "PROMISE_MADE"
            ? `作出承诺：${String(e.payload.description ?? "")}`
            : e.type === "PROMISE_FULFILLED"
              ? `承诺已兑现：${String(e.payload.promiseId)}`
              : `承诺已违背：${String(e.payload.promiseId)}`,
        importance: 1,
        importanceLevel: "S",
        factKind: "certain",
        tags: ["承诺", "不可逆"],
      }),
    ],
  },
  {
    // 唯一物品获得/失去（S 级）
    match: (e) => (e.type === "ITEM_ACQUIRED" || e.type === "ITEM_REMOVED") && e.importance === "S",
    extract: (e) => [
      memory(e, {
        category: "item",
        subjectIds: [String(e.actorId ?? ""), String(e.payload.itemId)].filter(Boolean),
        content: `${e.type === "ITEM_ACQUIRED" ? "获得" : "失去"}唯一物品 ${String(e.payload.itemId)}（来源：${String(e.payload.source ?? e.payload.reason ?? "未知")}）`,
        importance: 1,
        importanceLevel: "S",
        factKind: "certain",
        tags: ["物品", "唯一"],
      }),
    ],
  },
  {
    // 阵营变化（A 级）
    match: (e) => e.type === "FACTION_REPUTATION_CHANGED",
    extract: (e) => [
      memory(e, {
        category: "faction",
        subjectIds: [String(e.payload.factionId)],
        relatedEntityIds: [String(e.actorId ?? "")].filter(Boolean),
        content: `与势力 ${String(e.payload.factionId)} 的声望变化 ${Number(e.payload.delta) > 0 ? "+" : ""}${String(e.payload.delta)}（当前 ${String(e.payload.valueAfter)}）`,
        importance: 0.7,
        importanceLevel: "A",
        factKind: "certain",
        tags: ["阵营", "声望"],
      }),
    ],
  },
  {
    // 关系变化（A 级，仅在幅度显著时）
    match: (e) => e.type === "RELATION_CHANGED" && Math.abs(Number(e.payload.delta)) >= 5,
    extract: (e) => [
      memory(e, {
        category: "relationship",
        subjectIds: [String(e.payload.subjectId), String(e.payload.targetId)].filter(Boolean),
        content: `${String(e.payload.subjectId)} 对 ${String(e.payload.targetId)} 的${String(e.payload.dimension)}变化 ${Number(e.payload.delta) > 0 ? "+" : ""}${String(e.payload.delta)}（当前 ${String(e.payload.valueAfter)}）`,
        importance: 0.65,
        importanceLevel: "A",
        factKind: "certain",
        tags: ["关系", String(e.payload.dimension)],
      }),
    ],
  },
  {
    // NPC 获知事实（A 级；知识来源可追溯）
    match: (e) => e.type === "NPC_LEARNED_FACT",
    extract: (e) => [
      memory(e, {
        category: "knowledge",
        subjectIds: [String(e.payload.npcId)],
        relatedEntityIds: [String(e.payload.factId)],
        content: `${String(e.payload.npcId)} 获知了 ${String(e.payload.factId)}（途径：${String(e.payload.knowledgeKind)}）`,
        importance: 0.7,
        importanceLevel: "A",
        factKind: e.payload.knowledgeKind === "certain" ? "certain" : "belief",
        tags: ["知识", String(e.payload.knowledgeKind)],
      }),
    ],
  },
  {
    // 关键剧情（S/A 级事件本身）
    match: (e) => (e.importance === "S" || e.importance === "A") && e.type !== "PLAYER_INTENT_DECLARED",
    extract: (e) => [
      memory(e, {
        category: "story",
        subjectIds: [String(e.actorId ?? ""), ...(e.targetIds ?? [])].filter(Boolean),
        content: `${e.type}：${JSON.stringify(e.payload).slice(0, 200)}`,
        importance: e.importance === "S" ? 0.95 : 0.7,
        importanceLevel: e.importance as Importance,
        factKind: "certain",
        tags: [e.type],
      }),
    ],
  },
];

/** 从单个事件抽取记忆（核心抽取器） */
export function extractMemoriesFromEvent(event: GameEvent): MemoryRecordInput[] {
  const results: MemoryRecordInput[] = [];
  for (const extractor of EXTRACTORS) {
    if (extractor.match(event)) {
      results.push(...extractor.extract(event));
    }
  }
  return results;
}

/** 批量抽取 */
export function extractMemoriesFromEvents(events: GameEvent[]): MemoryRecordInput[] {
  const out: MemoryRecordInput[] = [];
  for (const event of events) out.push(...extractMemoriesFromEvent(event));
  return out;
}

/** 生成记忆 ID */
export function newMemoryId(): string {
  return `mem_${uuid()}`;
}
