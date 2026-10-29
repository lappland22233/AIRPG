import { afterEach, expect, it, vi } from "vitest";
import { createPinia, setActivePinia } from "pinia";
import { useGameStore } from "@/app/stores/game";
import { useAiConfigStore } from "@/app/stores/ai-config";
import { narrativeHistoryRepository } from "@/db/repositories/narrative-history-repository";
import { aiService } from "@/modules/ai/ai-service";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { resetDatabase, startTemplateWorld, testWorld } from "@/tests/helpers/engine-test-utils";

afterEach(() => vi.restoreAllMocks());

it("开战和战斗行动提交后即使叙事保存失败仍返回成功", async () => {
  await resetDatabase();
  setActivePinia(createPinia());
  const world = testWorld();
  world.npcs = [];
  world.ruleset.combat.turnOrder = "alternating";
  const runtime = await startTemplateWorld(world);
  const enemy = createNpcCharacter(world, runtime.timelineId, { name: "比试对手", locationId: runtime.getPlayer()!.locationId });
  await runtime.spawnCharacter(enemy);
  const game = useGameStore();
  await game.ensureGame(world.id);
  vi.spyOn(narrativeHistoryRepository, "put").mockRejectedValue(new Error("叙事存储不可用"));

  const started = await game.startCombat([enemy.id], { mode: "sparring" });
  expect(started.ok).toBe(true);
  expect(game.combat).toMatchObject({ mode: "sparring", status: "active" });
  expect(game.lastError).toContain("战斗已开始");

  const action = await game.combatAct("wait");
  expect(action.ok).toBe(true);
  expect(game.lastError).toContain("战斗行动已结算");
  const restored = await GameRuntime.load(world.id, runtime.timelineId);
  expect(restored?.getCombat()?.commandSequence).toBe(1);
});

it("战斗叙事使用本次指令且禁止生成额外提议", async () => {
  await resetDatabase();
  setActivePinia(createPinia());
  const world = testWorld();
  world.npcs = [];
  world.ruleset.combat.turnOrder = "alternating";
  const runtime = await startTemplateWorld(world);
  const enemy = createNpcCharacter(world, runtime.timelineId, { name: "比试对手", locationId: runtime.getPlayer()!.locationId });
  await runtime.spawnCharacter(enemy);
  const configStore = useAiConfigStore();
  await configStore.saveConfig(configStore.createDraft(world.id), "test-key");
  const abort = new Error("test cancellation");
  abort.name = "AbortError";
  const generate = vi.spyOn(aiService, "generate").mockRejectedValue(abort);
  const game = useGameStore();
  await game.ensureGame(world.id);
  expect((await game.submitAction("rest", { hours: 1 })).ok).toBe(true);
  generate.mockClear();

  expect((await game.startCombat([enemy.id], { mode: "sparring" })).ok).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][0]).toMatchObject({
    action: { type: "start_combat", targetIds: [enemy.id], parameters: { mode: "sparring" } },
    allowProposals: false,
  });
  generate.mockClear();
  expect((await game.combatAct("wait")).ok).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
  expect(generate.mock.calls[0][0]).toMatchObject({
    action: { type: "combat_action", parameters: { kind: "wait" } },
    allowProposals: false,
  });
});
