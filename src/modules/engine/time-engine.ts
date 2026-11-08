/**
 * 时间引擎：世界时间推进、昼夜计算、定时事件触发。
 * 时间只能由明确行动/事件推进，不因叙事长度自动流逝。
 */

import type { ProposedEvent } from "@/types";
import type { GameState } from "./game-state";
import { deriveWorldTickingEvents } from "./world-ticking-engine";
import { deriveRumorSpreadEvents } from "./rumor-propagation";

export const MINUTES_PER_DAY = 24 * 60;

/** 推进世界时间（分钟）→ WORLD_TIME_ADVANCED 事件 */
export function buildTimeAdvanceEvents(state: GameState, minutes: number, reason: string): ProposedEvent[] {
  const amount = Math.max(0, Math.floor(minutes));
  if (amount === 0) return [];
  const from = state.worldTime;
  const to = from + amount;
  return [
    {
      type: "WORLD_TIME_ADVANCED",
      payload: { from, to, minutes: amount, reason },
      reason,
      importance: "B",
    },
  ];
}

/** 时间推进后的派生事件；普通任务期限由下次玩家行动边界结算。 */
export function deriveTimeEvents(state: GameState, previousWorldTime: number): ProposedEvent[] {
  const events: ProposedEvent[] = [];
  const rules = state.world.ruleset.time;
  for (const scheduled of rules.scheduledEvents) {
    if (scheduled.worldTimeTrigger > previousWorldTime && scheduled.worldTimeTrigger <= state.worldTime) {
      events.push({
        type: scheduled.eventType,
        payload: { ...scheduled.payload, scheduled: true },
        reason: `定时事件 ${scheduled.id}`,
        importance: "A",
      });
    }
  }

  // 阶段六：NPC 确定性日常日程判定（按世界时间触发移动，非队伍成员）
  for (const character of state.characters.values()) {
    if (character.kind !== "npc" || !character.alive || state.party.includes(character.id)) continue;
    if (!character.schedule || character.schedule.length === 0) continue;
    const sorted = [...character.schedule].sort((a, b) => a.worldTimeStart - b.worldTimeStart);
    const active = sorted.filter((s) => s.worldTimeStart <= state.worldTime).pop();
    if (active && active.locationId !== character.locationId && state.world.locations.some((l) => l.id === active.locationId)) {
      if (active.worldTimeStart > previousWorldTime || previousWorldTime === 0) {
        events.push({
          type: "NPC_MOVED",
          actorId: character.id,
          targetIds: [],
          payload: {
            characterId: character.id,
            fromLocationId: character.locationId,
            toLocationId: active.locationId,
            reason: `日程：${active.activity ?? "日常转移"}`,
            activity: active.activity,
          },
          reason: `日程：${active.activity ?? "日常转移"}`,
          importance: "C",
        });
      }
    }
  }

  // 零 Token 消耗场外区域自律演化（VIP 巡逻、未接委托自然过期）
  events.push(...deriveWorldTickingEvents(state, previousWorldTime));

  // 流言商路拓扑涟漪扩散
  events.push(...deriveRumorSpreadEvents(state, previousWorldTime));

  return events;
}

export interface WorldClock {
  day: number;
  hour: number;
  minute: number;
  /** 0=深夜 1=早晨 2=白天 3=傍晚 */
  phase: "night" | "dawn" | "day" | "dusk";
}

export function readWorldClock(worldTime: number): WorldClock {
  const total = Math.max(0, Math.floor(worldTime));
  const day = Math.floor(total / MINUTES_PER_DAY) + 1;
  const minuteOfDay = total % MINUTES_PER_DAY;
  const hour = Math.floor(minuteOfDay / 60);
  const minute = minuteOfDay % 60;
  let phase: WorldClock["phase"] = "day";
  if (hour < 5) phase = "night";
  else if (hour < 8) phase = "dawn";
  else if (hour < 18) phase = "day";
  else phase = "dusk";
  return { day, hour, minute, phase };
}

export function formatWorldClock(worldTime: number): string {
  const clock = readWorldClock(worldTime);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `第 ${clock.day} 天 ${pad(clock.hour)}:${pad(clock.minute)}`;
}
