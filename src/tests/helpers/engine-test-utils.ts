/**
 * 引擎测试辅助：数据库重置、世界/角色构造、周任务测试小工具。
 */

import { runInTransaction, resetDbSingletonForTests } from "@/db/indexed-db";
import { STORE_NAMES } from "@/db/schema";
import { setActiveGlobalConfigId } from "@/modules/ai/ai-config-resolver";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import type { GameState } from "@/modules/engine/game-state";
import type { GameEvent, QuestState, WorldDefinition } from "@/types";

export async function resetDatabase(): Promise<void> {
  await runInTransaction([...STORE_NAMES], "readwrite", (tx) => {
    for (const name of STORE_NAMES) tx.objectStore(name).clear();
  });
  setActiveGlobalConfigId(null);
}

export function testWorld(): WorldDefinition {
  const world = buildGrayHarborWorld();
  // 周任务另有专项测试（weekly-*.test.ts）；此处关闭，避免派生周任务的奖励
  // 扰动既有用例的精确断言（金币/经验等）。周任务用例按需显式开启。
  if (world.ruleset.time.weekly) world.ruleset.time.weekly.enabled = false;
  return world;
}

/** 与真实流程一致：世界定义先持久化，再从默认起点开始新游戏 */
export async function startTemplateWorld(world: WorldDefinition): Promise<GameRuntime> {
  await worldsRepository.put(world);
  return GameRuntime.startNewGame(world, {
    name: "旅行者",
    startLocationId: world.locations.find((l) => l.discoveredByDefault)?.id ?? world.locations[0].id,
    startingGold: 0,
  });
}

/** 推进游戏时间：每次休息 24 小时（rest 上限），共 days 个游戏日；返回途中产生的全部事件 */
export async function advanceWorldDays(runtime: GameRuntime, days: number): Promise<GameEvent[]> {
  const playerId = runtime.getPlayer()!.id;
  const events: GameEvent[] = [];
  for (let day = 0; day < days; day++) {
    const result = await runtime.submit({ type: "rest", actorId: playerId, parameters: { hours: 24 } });
    events.push(...result.events);
  }
  return events;
}

/** 当前状态中的全部周任务（type === "weekly"） */
export function weeklyQuestsOf(state: GameState): QuestState[] {
  return [...state.quests.values()].filter((q) => q.type === "weekly");
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * 比较用归一化：把 uuid 形态字符串与墙上时钟时间戳替换为占位符，
 * 用于「确定性重放一致」断言（事件 id / 角色 id / Date.now 等天生不同）。
 */
export function normalizeForCompare(value: unknown): unknown {
  if (typeof value === "string") return value.replace(UUID_RE, "<uuid>");
  if (typeof value === "number") return value > 1e11 ? "<wall-clock>" : value;
  if (Array.isArray(value)) return value.map((v) => normalizeForCompare(v));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      // 键也归一化（关系地图以玩家 UUID 为键——两个跑批会不同）
      out[k.replace(UUID_RE, "<uuid>")] = normalizeForCompare(v);
    }
    return out;
  }
  return value;
}

export { resetDbSingletonForTests };
