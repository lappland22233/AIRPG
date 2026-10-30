import type { GameEvent, QuestDefinition } from "@/types";
import { canTransition } from "../quest-transitions";
import { objectivesOf } from "../quest-engine";
import type { GameState } from "../game-state";

export function applyQuestEvent(state: GameState, event: GameEvent): boolean {
  const p = event.payload;
  switch (event.type) {
    case "QUEST_ACCEPTED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        if (!canTransition(quest.status, "active")) {
          throw new Error(`applyEvents: 任务状态不允许接受 ${quest.status}`);
        }
        // from 取真实前态（重复任务可从 completed 重新激活，不能一律写成 available）
        const from = quest.status;
        if (from === "completed" && p.restarted === true) {
          quest.stage = 0;
          quest.objectives = quest.objectives.map((objective) => ({ ...objective, current: 0, completed: false }));
          quest.completedAt = undefined;
          quest.rewardsClaimed = false;
          quest.repeatCount += 1;
        } else if (from === "completed" && (p.acceptedAtTurn !== undefined || p.restarted !== undefined)) {
          // 新事件由宿主冻结是否允许重复；旧事件继续按旧语义重放。
          throw new Error("applyEvents: 任务不可重复接受");
        }
        quest.status = "active";
        quest.acceptedAtTurn = typeof p.acceptedAtTurn === "number" ? p.acceptedAtTurn : undefined;
        quest.expiresAtTurn = typeof p.expiresAtTurn === "number" ? p.expiresAtTurn : undefined;
        quest.updatedAt = state.worldTime;
        quest.history.push({ from, to: "active", at: state.worldTime, eventId: event.id });
      }
      return true;
    }
    case "QUEST_UNLOCKED": {
      // 前置任务完成 → locked 解锁为 available（由任务派生发出，不再依赖推导期直接改状态）
      const quest = state.quests.get(String(p.questId));
      if (quest && canTransition(quest.status, "available")) {
        const from = quest.status;
        quest.status = "available";
        quest.updatedAt = state.worldTime;
        quest.history.push({
          from,
          to: "available",
          at: state.worldTime,
          eventId: event.id,
          note: "前置任务完成，任务解锁",
        });
      }
      return true;
    }
    case "QUEST_STAGE_CHANGED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        // P2-2：阶段推进不是状态变迁——记录真实阶段跨度（fromStage/toStage），
        // 而不是 push 一条 from/to 都是 "active" 的伪状态历史
        const fromStage = quest.stage;
        const toStage = Number(p.toStage);
        quest.stage = toStage;
        quest.updatedAt = state.worldTime;
        quest.history.push({
          from: quest.status,
          to: quest.status,
          fromStage,
          toStage,
          at: state.worldTime,
          eventId: event.id,
          note: `阶段 ${fromStage} → ${toStage}`,
        });
      }
      return true;
    }
    case "QUEST_OBJECTIVE_PROGRESS": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        const obj = quest.objectives.find((o) => o.objectiveId === String(p.objectiveId));
        if (obj) {
          obj.current = Number(p.current);
          obj.completed = obj.current >= obj.required;
        }
      }
      return true;
    }
    case "QUEST_COMPLETED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        quest.status = "completed";
        quest.completedAt = state.worldTime;
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: "active", to: "completed", at: state.worldTime, eventId: event.id });
      }
      return true;
    }
    case "QUEST_FAILED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        quest.status = "failed";
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: "active", to: "failed", at: state.worldTime, eventId: event.id, note: String(p.reason ?? "") });
      }
      return true;
    }
    case "QUEST_ABANDONED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        quest.status = "abandoned";
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: "active", to: "abandoned", at: state.worldTime, eventId: event.id });
      }
      return true;
    }
    case "WEEKLY_QUEST_ASSIGNED": {
      // 周任务生成即 active（available 只能迁移到 active/locked）；
      // 定义快照随事件载荷固化进 weeklyDefinition（快照不含 world，不能依赖 world.quests）
      const definition = p.definition as unknown as QuestDefinition;
      const questId = String(p.questId);
      const at = state.worldTime;
      state.quests.set(questId, {
        id: questId,
        definitionId: definition.id,
        worldId: state.worldId,
        timelineId: state.timelineId,
        title: definition.title,
        type: "weekly",
        status: "active",
        stage: 0,
        objectives: objectivesOf(definition).map((o) => ({
          objectiveId: o.objectiveId,
          description: o.description,
          type: o.type,
          targetId: o.targetId,
          required: o.required,
          current: 0,
          completed: false,
          dynamicRule: o.dynamicRule,
        })),
        createdAt: at,
        updatedAt: at,
        history: [{ from: null, to: "active", at, eventId: event.id, note: "周任务自动接取" }],
        relatedCharacters: [...definition.relatedCharacters],
        relatedLocations: [...definition.relatedLocations],
        repeatCount: 0,
        rewardsClaimed: false,
        weekIndex: Number(p.weekIndex),
        expiresAtWorldTime: Number(p.expiresAtWorldTime),
        weeklyDefinition: definition,
      });
      return true;
    }
    case "WEEKLY_QUEST_EXPIRED": {
      const quest = state.quests.get(String(p.questId));
      if (quest) {
        if (!canTransition(quest.status, "abandoned")) {
          throw new Error(`applyEvents: 任务状态不允许作废 ${quest.status}`);
        }
        const from = quest.status;
        quest.status = "abandoned";
        quest.updatedAt = state.worldTime;
        quest.history.push({
          from,
          to: "abandoned",
          at: state.worldTime,
          eventId: event.id,
          note: "weekly_expired｜周任务到期作废（不惩罚）",
        });
      }
      return true;
    }
    case "WEEKLY_QUESTS_ROLLED": {
      state.weeklyWeekIndex = Number(p.weekIndex);
      return true;
    }
    default:
      return false;
  }
}

