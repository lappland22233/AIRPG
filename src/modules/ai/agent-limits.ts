import type { AgentLimits } from "@/types/ai";

export const DEFAULT_AGENT_LIMITS: AgentLimits = {
  maxRequests: 12, maxStepsPerAgent: 4, maxToolCalls: 32, maxDurationMs: 120000, maxTotalTokens: 64000,
};

export const AGENT_LIMIT_KEYS = Object.keys(DEFAULT_AGENT_LIMITS) as Array<keyof AgentLimits>;
// Browsers and Node timers accept at most a signed 32-bit millisecond delay.
export const MAX_AGENT_DURATION_MS = 2_147_483_647;

export function isValidAgentLimit(key: keyof AgentLimits, value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 &&
    (key !== "maxDurationMs" || value <= MAX_AGENT_DURATION_MS);
}
