import type { GameEvent, ObjectiveDefinition, ObjectiveType, QuestDefinition, QuestStageDefinition } from "@/types";
import { canTransition } from "../quest-transitions";
import { objectivesOf } from "../quest-engine";
import type { GameState } from "../game-state";
import { uuid } from "@/db/uuid";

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
        const fromStatus = quest.status;
        quest.status = "failed";
        quest.updatedAt = state.worldTime;
        quest.history.push({ from: fromStatus, to: "failed", at: state.worldTime, eventId: event.id, note: String(p.reason ?? "") });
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
    case "QUEST_ADDED": {
      const questId = String(p.questId);
      if (!questId || state.quests.has(questId)) return true;
      const title = String(p.title ?? "未命名任务");
      const description = String(p.description ?? "");
      const category = (p.category ?? "side") as "side" | "emergent" | "bounty";
      const issuerNpcId = p.issuerNpcId ? String(p.issuerNpcId) : undefined;
      const targetLocationId = p.targetLocationId ? String(p.targetLocationId) : undefined;
      const stagesRaw = Array.isArray(p.stages) ? p.stages : [];
      const objectivesRaw = Array.isArray(p.objectives) ? p.objectives : [];
      const rewardsRaw = (p.rewards ?? {}) as Record<string, unknown>;

      const stages: QuestStageDefinition[] = stagesRaw.length > 0
        ? stagesRaw.map((s: any, idx: number) => ({
            stageIndex: typeof s.stageIndex === "number" ? s.stageIndex : typeof s.stage === "number" ? s.stage : idx,
            title: String(s.title ?? `阶段 ${idx + 1}`),
            description: String(s.description ?? `阶段 ${idx}`),
            objectives: Array.isArray(s.objectives) ? s.objectives.map((o: any, oIdx: number) => ({
              objectiveId: String(o.objectiveId ?? o.id ?? `${event.id}:s${idx}:obj:${oIdx}`),
              description: String(o.description ?? ""),
              type: (o.type ?? o.kind ?? "custom") as ObjectiveType,
              targetId: o.targetId ?? o.target,
              required: Number(o.required ?? o.count ?? 1),
            })) : [],
          }))
        : [{
            stageIndex: 0,
            title: title,
            description,
            objectives: objectivesRaw.map((o: any, oIdx: number) => ({
              objectiveId: String(o.objectiveId ?? o.id ?? `${event.id}:obj:${oIdx}`),
              description: String(o.description ?? ""),
              type: (o.type ?? o.kind ?? "custom") as ObjectiveType,
              targetId: o.targetId ?? o.target,
              required: Number(o.required ?? o.count ?? 1),
            })),
          }];

      const allObjectives: ObjectiveDefinition[] = stages.flatMap((s) => s.objectives);

      const definition: QuestDefinition = (p.definition as QuestDefinition) ?? {
        id: questId,
        title,
        description,
        type: "side",
        category,
        issuerNpcId,
        repeatable: false,
        prerequisites: [],
        stages,
        objectives: allObjectives,
        successConditions: (p.successConditions as any) ?? [
          { kind: "questObjectivesCompleted", questId } as any,
        ],
        failureConditions: (p.failureConditions as any) ?? [],
        rewards: {
          exp: Number(rewardsRaw.exp ?? 50),
          currencies: rewardsRaw.gold ? { gold: Number(rewardsRaw.gold) } : {},
          items: Array.isArray(rewardsRaw.itemTemplateIds)
            ? rewardsRaw.itemTemplateIds.map((itemId) => ({ itemId: String(itemId), quantity: 1 }))
            : [],
        },
        relatedCharacters: issuerNpcId ? [issuerNpcId] : [],
        relatedLocations: targetLocationId ? [targetLocationId] : [],
      };

      // 双写机制：更新 dynamicQuests 与 world.quests
      if (!state.world.quests.some((q) => q.id === questId)) {
        state.world = {
          ...state.world,
          quests: [...state.world.quests, definition],
        };
      }
      if (!state.dynamicQuests.some((q) => q.id === questId)) {
        state.dynamicQuests.push(definition);
      }

      // 初始化 QuestState（状态为 available，等待玩家接取或已自动确认）
      const at = state.worldTime;
      const initialStatus = p.autoAccept === true ? "active" : "available";
      state.quests.set(questId, {
        id: questId,
        definitionId: questId,
        worldId: state.worldId,
        timelineId: state.timelineId,
        title,
        type: "side",
        status: initialStatus,
        stage: 0,
        objectives: allObjectives.map((o) => ({
          objectiveId: o.objectiveId,
          description: o.description,
          type: o.type,
          targetId: o.targetId,
          required: o.required,
          current: 0,
          completed: false,
        })),
        createdAt: at,
        updatedAt: at,
        history: [{ from: null, to: initialStatus, at, eventId: event.id, note: "AI 动态任务生成" }],
        relatedCharacters: definition.relatedCharacters,
        relatedLocations: definition.relatedLocations,
        repeatCount: 0,
        rewardsClaimed: false,
      });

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

