import type { CharacterState } from "@/types";
import { recalculateCharacter } from "../attribute-calculator";
import type { GameState } from "../game-state";

export function requireCharacter(state: GameState, id: string): CharacterState {
  const c = state.characters.get(id);
  if (!c) throw new Error(`applyEvents: 角色不存在 ${id}`);
  return c;
}

/** 世界等级上限（规则非法时退化为 1；归约层钳制的唯一口径） */
export function levelCapOf(state: GameState): number {
  const raw = Number(state.world.ruleset.formulas.levelCap);
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

export function recalc(state: GameState, character: CharacterState): void {
  const itemDefs = new Map(state.world.items.map((i) => [i.id, i]));
  const updated = recalculateCharacter(
    character,
    state.world.attributeDefinitions,
    state.world.ruleset,
    state.itemInstances,
    itemDefs,
    state.world.skills,
  );
  state.characters.set(updated.id, updated);
}
