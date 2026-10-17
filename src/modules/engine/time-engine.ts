/**
 * 时间引擎：世界时间推进、昼夜计算、定时事件触发。
 * 时间只能由明确行动/事件推进，不因叙事长度自动流逝。
 */

import type { ProposedEvent } from "@/types";
import type { GameState } from "./game-state";
import { checkQuestTimeouts } from "./quest-engine";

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

/** 时间推进后的派生事件（定时事件 + 任务超时） */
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
  events.push(...checkQuestTimeouts(state));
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
