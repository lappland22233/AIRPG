/**
 * 目标指示组合式函数：把 store 的只读视图喂给 modules/guidance 的纯推导层，
 * 供 GameView / AppShell / QuestView 共用，避免三处重复组装同一份输入快照。
 */

import { computed, type ComputedRef } from "vue";
import { useGameStore } from "@/app/stores/game";
import { suggestActions, type ReachableLocation } from "@/modules/guidance/action-suggester";
import { deriveCurrentGoal } from "@/modules/guidance/goal-guidance";
import type { GuidanceGoal, RecommendedAction } from "@/types/guidance";

export interface GoalGuidanceView {
  goal: ComputedRef<GuidanceGoal | null>;
  recommendations: ComputedRef<RecommendedAction[]>;
}

export function useGoalGuidance(): GoalGuidanceView {
  const game = useGameStore();

  const goal = computed<GuidanceGoal | null>(() => {
    if (!game.world || !game.player) return null;
    return deriveCurrentGoal({
      world: game.world,
      quests: game.quests,
      player: game.player,
      npcsHere: game.npcsHere,
      reachableLocationIds: game.reachableLocations.map((l) => l.id),
      endingId: game.currentEnding?.id ?? null,
      characters: game.characters,
      locations: game.locations,
      turnCount: game.turnCount,
    });
  });

  const recommendations = computed<RecommendedAction[]>(() => {
    const currentGoal = goal.value;
    if (!game.world || !game.player || !currentGoal) return [];
    const runtimeByLocation = new Map(game.locations.map((l) => [l.locationId, l]));
    const reachable: ReachableLocation[] = game.reachableLocations.map((loc) => ({
      ...loc,
      visitedCount: runtimeByLocation.get(loc.id)?.visitedCount,
    }));
    return suggestActions({
      goal: currentGoal,
      world: game.world,
      player: game.player,
      quests: game.quests,
      characters: game.characters,
      npcsHere: game.npcsHere,
      reachableLocations: reachable,
      inventory: game.player.inventory ?? [],
      availableQuests: game.availableQuests,
      currentLocationId: game.player.locationId,
    });
  });

  return { goal, recommendations };
}
