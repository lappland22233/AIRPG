import type { ActionExecuteInput, ActionTypeDefinition } from "@/types";
import type { GameState } from "./game-state";
import { buildTimeAdvanceEvents } from "./time-engine";

/** Explicit targets are real, living people within reach, never names invented by a prompt. */
export function requirePresentNpcTargets(input: ActionExecuteInput, state: GameState): void {
  if (input.targetIds.length > 1) throw new Error("一次行动只能指定一位交互对象");
  const actor = state.characters.get(input.actorId);
  for (const targetId of input.targetIds) {
    const target = state.characters.get(targetId);
    if (!target || target.kind !== "npc" || !target.alive) throw new Error("交互对象必须是存活的 NPC");
    if (target.locationId !== actor?.locationId) throw new Error(`${target.name} 不在当前地点`);
  }
}

/**
 * A freeform action records what the player tries, not whether it succeeds.
 * Any resulting game fact must come from a separately verified event proposal.
 */
export const freeformAttemptAction: ActionTypeDefinition = {
  type: "attempt",
  label: "自主行动",
  description: "描述想尝试的行动；记录意图与时间消耗，不把愿望直接结算为成功",
  parameterSchema: {
    type: "object",
    properties: { intent: { type: "string", minLength: 1, maxLength: 1000 } },
    required: ["intent"],
    additionalProperties: false,
  },
  execute(input, ctx) {
    const state = ctx.gameState;
    if (!state) throw new Error("行动上下文缺少 gameState");
    const intent = String(input.parameters.intent ?? "").trim();
    if (!intent) throw new Error("先写下你想尝试的行动");
    requirePresentNpcTargets(input, state);
    return [
      {
        type: "PLAYER_INTENT_DECLARED",
        actorId: input.actorId,
        targetIds: [...input.targetIds],
        payload: { intent },
        reason: "玩家自主声明尝试；不代表行动已成功",
        importance: "A",
      },
      ...buildTimeAdvanceEvents(state, state.world.ruleset.time.minutesPerTurnBase, "尝试自主行动"),
    ];
  },
};
