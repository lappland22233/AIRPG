/**
 * 核心记忆抽取器：从已提交事件抽取结构化长期记忆（L3）。
 * 抽取结果经冲突检查后写入；冲突时建立版本关系（superseded），不删除旧记录。
 */

import { uuid } from "@/db/uuid";
import type { EventId, GameEvent, Importance, MemoryRecordInput } from "@/types";

type Extractor = (event: GameEvent) => MemoryRecordInput[];

function memory(
  event: GameEvent,
  input: Omit<MemoryRecordInput, "sourceEventIds" | "validFrom" | "sourceSeq">,
): MemoryRecordInput {
  return {
    ...input,
    sourceEventIds: [event.id as EventId],
    validFrom: event.occurredAt,
    sourceSeq: event.seq,
  };
}

/** 已被专用抽取器处理的事件类型（兜底抽取器排除这些） */
const HANDLED_TYPES = new Set([
  "PLAYER_INTENT_DECLARED", "CHARACTER_DIED", "CHARACTER_REVIVED",
  "QUEST_COMPLETED", "QUEST_FAILED", "PROMISE_MADE", "PROMISE_FULFILLED", "PROMISE_BROKEN",
  "FACTION_REPUTATION_CHANGED", "RELATION_CHANGED", "NPC_LEARNED_FACT",
]);

/** 按事件类型生成自然语言描述（优先使用人类可读名称，替代裸 ID） */
function describeEventNatural(event: GameEvent): string {
  const p = event.payload;
  const itemLabel = String(p.itemName ?? p.name ?? p.itemId ?? "未知");
  const locLabel = String(p.locationName ?? p.toLocationName ?? p.name ?? p.toLocationId ?? "未知地点");
  const charLabel = String(p.characterName ?? p.targetName ?? p.name ?? p.characterId ?? "某人");
  const questLabel = String(p.questTitle ?? p.questName ?? p.questId ?? "未知任务");

  switch (event.type) {
    case "ITEM_ACQUIRED":
      return `获得了物品 ${itemLabel}（来源：${String(p.source ?? p.reason ?? "未知")}）`;
    case "ITEM_REMOVED":
      return `失去了物品 ${itemLabel}（原因：${String(p.reason ?? "未知")}）`;
    case "ITEM_CONSUMED":
      return `消耗了物品 ${itemLabel}`;
    case "PLAYER_MOVED":
      return `前往了 ${locLabel}`;
    case "NPC_MOVED":
      return `${charLabel} 前往了 ${locLabel}`;
    case "CHARACTER_TALKED":
      return `与 ${charLabel} 交谈了关于「${String(p.topic ?? "")}」的内容`;
    case "DAMAGE_APPLIED":
      return `${String(p.targetName ?? p.targetId ?? "某人")} 受到了 ${Number(p.amount ?? 0)} 点伤害`;
    case "CHARACTER_HEALED":
      return `${String(p.targetName ?? p.targetId ?? "某人")} 恢复了生命`;
    case "GOLD_CHANGED":
      return `${Number(p.delta) >= 0 ? "获得" : "花费"}了 ${Math.abs(Number(p.delta))} ${String(p.currencyId ?? "金币")}`;
    case "EXPERIENCE_GAINED":
      return `获得了 ${Number(p.amount ?? 0)} 点经验`;
    case "LEVEL_UP":
      return `升到了 ${Number(p.toLevel ?? 0)} 级`;
    case "QUEST_ACCEPTED":
      return `接受了任务「${questLabel}」`;
    case "QUEST_STAGE_CHANGED":
      return `任务「${questLabel}」阶段变化：${String(p.stageTitle ?? p.stageId ?? "")}`;
    case "QUEST_COMPLETED":
      return `完成了任务「${questLabel}」`;
    case "QUEST_FAILED":
      return `任务「${questLabel}」失败了`;
    case "WORLD_TIME_ADVANCED":
      return `时间推进到第 ${Math.floor(Number(p.to ?? 0) / (24 * 60)) + 1} 天`;
    case "CHARACTER_INCAPACITATED":
      return `${charLabel} 被击倒了`;
    case "CHARACTER_RECOVERED":
      return `${charLabel} 恢复了行动能力`;
    case "COMPANION_RECRUITED":
      return `${charLabel} 加入了队伍`;
    case "COMPANION_DISMISSED":
      return `${charLabel} 离开了队伍`;
    default: {
      // 通用模板：提取 payload 中的关键信息
      const keys = Object.entries(p)
        .filter(([, v]) => typeof v === "string" || typeof v === "number")
        .slice(0, 4)
        .map(([k, v]) => `${k}=${v}`);
      return `${event.type}${keys.length > 0 ? "：" + keys.join("，") : ""}`;
    }
  }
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
    // 关键剧情（S/A 级事件本身）—— 自然语言模板替代裸 JSON.stringify
    match: (e) => (e.importance === "S" || e.importance === "A") && e.type !== "PLAYER_INTENT_DECLARED" && !HANDLED_TYPES.has(e.type),
    extract: (e) => [
      memory(e, {
        category: "story",
        subjectIds: [String(e.actorId ?? ""), ...(e.targetIds ?? [])].filter(Boolean),
        content: describeEventNatural(e),
        importance: e.importance === "S" ? 0.95 : 0.7,
        importanceLevel: e.importance as Importance,
        factKind: "certain",
        tags: [
          e.type,
          ...(e.payload?.itemId ? [`target:${e.payload.itemId}`] : e.payload?.locationId ? [`target:${e.payload.locationId}`] : []),
        ],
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

/** 批量抽取（含批内 sameFact 合并：同一批次中相同事实只保留最后一条） */
export function extractMemoriesFromEvents(events: GameEvent[]): MemoryRecordInput[] {
  const out: MemoryRecordInput[] = [];
  for (const event of events) out.push(...extractMemoriesFromEvent(event));
  // 批内合并：相同 (category, subjectIds排序, tags[0], targetTag) 的只保留最后一条
  const seen = new Map<string, number>();
  const merged: MemoryRecordInput[] = [];
  for (let i = 0; i < out.length; i++) {
    const input = out[i];
    const targetTag = input.tags?.find((t) => t.startsWith("target:")) ?? "";
    const key = `${input.category}|${[...input.subjectIds].sort().join(",")}|${input.tags?.[0] ?? ""}|${targetTag}`;
    if (input.category === "story" && key !== "||") {
      const prev = seen.get(key);
      if (prev !== undefined) {
        merged[prev] = input; // 替换为更新的版本
        continue;
      }
      seen.set(key, merged.length);
    }
    merged.push(input);
  }
  return merged;
}

/** 生成记忆 ID */
export function newMemoryId(): string {
  return `mem_${uuid()}`;
}
