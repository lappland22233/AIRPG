/**
 * 一致性检查器：存档级完整性校验。
 * - 事件序号连续（或明确分支关系）
 * - 事件引用对象存在
 * - 任务状态符合状态机
 * - 物品数量不违反规则
 * - NPC 知识来源可追溯
 * - 当前状态可由快照+事件增量验证（阶段 6 接入快照）
 */

import type { GameEvent, MemoryRecord, QuestState } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { QUEST_TRANSITIONS } from "@/types/quests";

export interface IntegrityProblem {
  severity: "error" | "warning";
  code: string;
  detail: string;
}

export interface IntegrityReport {
  ok: boolean;
  problems: IntegrityProblem[];
  checkedAt: number;
}

/** 事件链检查 */
export function checkEventChain(events: GameEvent[]): IntegrityProblem[] {
  const problems: IntegrityProblem[] = [];
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const seen = new Set<string>();
  let expected = 1;
  for (const event of sorted) {
    if (seen.has(event.id)) {
      problems.push({ severity: "error", code: "duplicate_event", detail: `重复事件 ID：${event.id}` });
    }
    seen.add(event.id);
    if (event.seq !== expected) {
      problems.push({
        severity: "error",
        code: "seq_gap",
        detail: `seq 不连续：期望 ${expected}，得到 ${event.seq}`,
      });
      expected = event.seq;
    }
    expected += 1;
  }
  return problems;
}

/** 权威状态检查（引用/状态机/数量/知识追溯） */
export function checkStateIntegrity(state: GameState, memories: MemoryRecord[] = []): IntegrityProblem[] {
  const problems: IntegrityProblem[] = [];
  const quests = state.quests ? [...state.quests.values()] : [];
  const characters = state.characters ? [...state.characters.values()] : [];

  // 任务状态机合法性
  for (const quest of quests) {
    // Weekly definitions are generated per period and stored in the quest
    // snapshot, not in the author's world quest list.
    const def = quest.type === "weekly" && quest.weeklyDefinition?.id === quest.definitionId
      ? quest.weeklyDefinition
      : state.world.quests.find((q) => q.id === quest.definitionId);
    if (!def) {
      problems.push({ severity: "error", code: "quest_def_missing", detail: `任务 ${quest.id} 缺少世界定义` });
      continue;
    }
    const legal = QUEST_TRANSITIONS[quest.status as keyof typeof QUEST_TRANSITIONS];
    if (!legal) {
      problems.push({ severity: "error", code: "quest_status_illegal", detail: `任务 ${quest.id} 状态非法：${quest.status}` });
    }
    // 历史最后一条的 to 应与当前状态一致
    const last = quest.history[quest.history.length - 1];
    if (last && last.to !== quest.status && quest.status !== "active") {
      problems.push({
        severity: "warning",
        code: "quest_history_mismatch",
        detail: `任务 ${quest.id} 历史终点 ${last.to} 与当前状态 ${quest.status} 不一致`,
      });
    }
    // P2-2：阶段推进记录必须带真实阶段跨度，且最终阶段与当前阶段一致
    for (const entry of quest.history) {
      const stageEntry = entry.fromStage !== undefined || entry.toStage !== undefined;
      if (stageEntry && (entry.fromStage === undefined || entry.toStage === undefined)) {
        problems.push({
          severity: "warning",
          code: "quest_stage_history_incomplete",
          detail: `任务 ${quest.id} 的阶段历史缺少完整跨度（fromStage/toStage）`,
        });
      }
    }
    const lastStageChange = [...quest.history].reverse().find((h) => h.toStage !== undefined);
    if (lastStageChange && lastStageChange.toStage !== quest.stage) {
      problems.push({
        severity: "warning",
        code: "quest_stage_mismatch",
        detail: `任务 ${quest.id} 阶段历史终点 ${lastStageChange.toStage} 与当前阶段 ${quest.stage} 不一致`,
      });
    }
    // 目标进度不得超出需求
    for (const objective of quest.objectives) {
      if (objective.current > objective.required) {
        problems.push({
          severity: "error",
          code: "objective_overflow",
          detail: `任务 ${quest.id} 目标 ${objective.objectiveId} 进度 ${objective.current} 超过需求 ${objective.required}`,
        });
      }
    }
  }

  // 物品数量非负；实例引用存在
  for (const character of characters) {
    for (const slot of character.inventory) {
      if (slot.quantity < 0) {
        problems.push({
          severity: "error",
          code: "negative_quantity",
          detail: `${character.name} 的物品 ${slot.itemId} 数量为负`,
        });
      }
      if (slot.instanceId && !state.itemInstances.has(slot.instanceId)) {
        problems.push({
          severity: "error",
          code: "instance_missing",
          detail: `${character.name} 的物品槽引用了不存在的实例 ${slot.instanceId}`,
        });
      }
    }
    // NPC 知识来源可追溯
    for (const knowledge of character.knowledge) {
      if (!knowledge.sourceEventId) {
        problems.push({
          severity: "error",
          code: "knowledge_untraceable",
          detail: `${character.name} 的知识 ${knowledge.factId} 缺少来源事件`,
        });
      }
    }
  }

  for (const memory of memories) {
    if (memory.status === "superseded" && !memory.supersededBy) {
      problems.push({
        severity: "warning",
        code: "superseded_without_successor",
        detail: `记忆 ${memory.id} 被取代但未记录取代者`,
      });
    }
  }

  return problems;
}

/** 记忆来源必须能在当前时间线事件中追溯；检查只报告，不会改写事件历史。 */
export function checkMemorySourceIntegrity(memories: MemoryRecord[], events: GameEvent[]): IntegrityProblem[] {
  const eventIds = new Set(events.map((event) => event.id));
  const problems: IntegrityProblem[] = [];
  for (const memory of memories) {
    const uniqueSources = new Set(memory.sourceEventIds);
    if (uniqueSources.size !== memory.sourceEventIds.length) {
      problems.push({ severity: "warning", code: "memory_source_duplicate", detail: `记忆 ${memory.id} 包含重复来源事件` });
    }
    const missing = memory.sourceEventIds.filter((id) => !eventIds.has(id));
    if (missing.length) {
      problems.push({ severity: "error", code: "memory_source_missing", detail: `记忆 ${memory.id} 引用了不存在的事件：${missing.join(", ")}` });
    }
    if (memory.sourceEventIds.length === 0) {
      problems.push({ severity: "warning", code: "memory_source_empty", detail: `记忆 ${memory.id} 没有可追溯的来源事件` });
    }
  }
  return problems;
}

/** 综合检查入口 */
export function runIntegrityCheck(state: GameState, events: GameEvent[], memories: MemoryRecord[] = []): IntegrityReport {
  const problems = [...checkEventChain(events), ...checkStateIntegrity(state, memories), ...checkMemorySourceIntegrity(memories, events)];
  return { ok: problems.every((p) => p.severity !== "error"), problems, checkedAt: Date.now() };
}
