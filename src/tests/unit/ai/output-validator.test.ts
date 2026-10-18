import { describe, expect, it, beforeEach, vi, afterEach } from "vitest";
import { parseStoryResponse, validateProposals, sanitizeFavorDelta } from "@/modules/ai/output-validator";
import { OutputValidationError } from "@/modules/ai/output-validator";
import { extractJsonPayload } from "@/modules/ai/output-schema";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { createNpcCharacter } from "@/modules/engine/character-factory";
import type { GameState } from "@/modules/engine/game-state";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
let runtime: GameRuntime;
let state: GameState;
let playerId: string;

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
  await worldsRepository.put(world);
  runtime = await GameRuntime.startNewGame(world, { name: "测试者", startLocationId: world.locations[0].id, startingGold: 50 });
  state = runtime.getState();
  playerId = runtime.getPlayer()!.id;
});

function validResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    narration: "海雾弥漫，你在码头边发现了一枚陌生的脚印。",
    proposedEvents: [],
    ...overrides,
  };
}

describe("parseStoryResponse", () => {
  it("解析合法 JSON", () => {
    const response = parseStoryResponse(JSON.stringify(validResponse()));
    expect(response.narration).toContain("海雾");
    expect(response.proposedEvents).toEqual([]);
  });

  it("容忍 markdown 围栏与前后杂质", () => {
    const raw = "以下是结果：\n```json\n" + JSON.stringify(validResponse()) + "\n```\n希望你喜欢";
    const response = parseStoryResponse(raw);
    expect(response.narration).toBeTruthy();
  });

  it("拒绝非 JSON", () => {
    expect(() => parseStoryResponse("这不是 JSON")).toThrow(OutputValidationError);
  });

  it("拒绝缺少必填字段", () => {
    expect(() => parseStoryResponse(JSON.stringify({ dialogue: [] }))).toThrow(/Schema/);
  });

  it("拒绝超长 narration（截断检测）", () => {
    expect(() => parseStoryResponse(JSON.stringify(validResponse({ narration: "x".repeat(8000) })))).toThrow(/截断/);
  });

  it("extractJsonPayload 截取首个 { 到末个 }", () => {
    expect(extractJsonPayload('前缀 {"a":1} 后缀')).toBe('{"a":1}');
  });
});

describe("validateProposals 四级权限与引用校验", () => {
  it("空提议通过", () => {
    const result = validateProposals(parseStoryResponse(JSON.stringify(validResponse())), state);
    expect(result.proposedEvents).toEqual([]);
    expect(result.rejected).toEqual([]);
  });

  it("未登记事件类型被拒绝", () => {
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ proposedEvents: [{ type: "MAGIC_HAPPENED", payload: {}, reason: "魔法" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.proposedEvents).toHaveLength(0);
    expect(result.rejected[0].reason).toContain("未登记的事件类型");
  });

  it("载荷不符合 Schema 被拒绝", () => {
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ proposedEvents: [{ type: "GOLD_CHANGED", payload: { delta: -10 }, reason: "扣钱" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.rejected[0].reason).toContain("载荷不合法");
  });

  it("引用不存在对象被拒绝", () => {
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ proposedEvents: [{ type: "RELATION_CHANGED", payload: { subjectId: "ghost", targetId: playerId, dimension: "trust", delta: 5 }, reason: "好感" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.rejected[0].reason).toContain("不存在");
  });

  it("合法条件事件被允许（conditional）", () => {
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ proposedEvents: [{ type: "RELATION_CHANGED", payload: { subjectId: playerId, targetId: playerId, dimension: "trust", delta: 5 }, reason: "好感提升" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.proposedEvents).toHaveLength(1);
    expect(result.decisions[0].decision.tier).toBe("conditional");
  });

  it("不可逆事件受世界规则约束（默认禁止 AI 提议）", () => {
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ proposedEvents: [{ type: "CHARACTER_DIED", payload: { characterId: playerId, cause: "剧情杀" }, reason: "戏剧性" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.proposedEvents).toHaveLength(0);
    expect(result.rejected[0].reason).toContain("不可逆");
    expect(result.decisions[0].decision.tier).toBe("restricted");
  });

  it("对话引用不存在的角色被记录", () => {
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ dialogue: [{ characterId: "ghost-npc", text: "你好" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.rejected.some((r) => r.reason.includes("对话引用"))).toBe(true);
  });

  it("AI 提议事件不等于已发生：需经回合管道才生效", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "商人", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    const response = parseStoryResponse(
      JSON.stringify(validResponse({ proposedEvents: [{ type: "GOLD_CHANGED", actorId: playerId, payload: { currencyId: world.currencies[0].id, delta: -999, reason: "购买" }, reason: "购买不存在的东西" }] })),
    );
    const result = validateProposals(response, state);
    expect(result.proposedEvents).toHaveLength(1); // 权限层通过
    // 但规则引擎结算时拒绝（货币不足），状态不变
    const goldBefore = runtime.getPlayer()!.currencies[world.currencies[0].id] ?? 0;
    // 模拟管道提交：直接 applyEvents 会抛错（货币不足）→ 证明非法提议无法改变状态
    const { applyEvent } = await import("@/modules/engine/game-state");
    expect(() =>
      applyEvent(runtime.getState(), {
        id: "e1", timelineId: runtime.timelineId, turnId: "t", seq: 1, type: "GOLD_CHANGED",
        actorId: playerId, targetIds: [], payload: { currencyId: world.currencies[0].id, delta: -999, reason: "x" },
        occurredAt: 0, sourceActionId: "a", rulesetVersion: 1, importance: "B",
      }),
    ).toThrow(/货币不足/);
    expect(runtime.getPlayer()!.currencies[world.currencies[0].id] ?? 0).toBe(goldBefore);
  });
});

describe("sanitizeFavorDelta favorDelta 轻校验", () => {
  it("characterId 不存在的角色被剔除，合法项保留", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "老盐", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    const out = sanitizeFavorDelta(
      {
        favorDelta: [
          { characterId: "ghost-npc", delta: 5, reason: "幽灵" },
          { characterId: npc.id, delta: 3, reason: "守信" },
        ],
      },
      runtime.getState(),
    );
    expect(out).toHaveLength(1);
    expect(out[0].characterId).toBe(npc.id);
    expect(out[0].delta).toBe(3);
    expect(out[0].reason).toBe("守信");
  });

  it("非 NPC（玩家自己）被剔除：不能给自己刷好感", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "账房先生·霍恩", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    const out = sanitizeFavorDelta(
      {
        favorDelta: [
          { characterId: playerId, delta: 10, reason: "自吹自擂" },
          { characterId: npc.id, delta: -2, reason: "账目不对" },
        ],
      },
      runtime.getState(),
    );
    expect(out).toHaveLength(1);
    expect(out[0].characterId).toBe(npc.id);
    expect(out[0].delta).toBe(-2);
  });

  it("delta 截断到 ±MAX_RELATION_DELTA（当前 20）", async () => {
    const a = createNpcCharacter(world, runtime.timelineId, { name: "商人甲", locationId: world.locations[0].id });
    const b = createNpcCharacter(world, runtime.timelineId, { name: "商人乙", locationId: world.locations[0].id });
    await runtime.spawnCharacter(a);
    await runtime.spawnCharacter(b);
    const out = sanitizeFavorDelta(
      {
        favorDelta: [
          { characterId: a.id, delta: 25, reason: "夸张的正向" },
          { characterId: b.id, delta: -30, reason: "夸张的负向" },
        ],
      },
      runtime.getState(),
    );
    expect(out.find((o) => o.characterId === a.id)!.delta).toBe(20);
    expect(out.find((o) => o.characterId === b.id)!.delta).toBe(-20);
    // 非有限数整条剔除
    const dropped = sanitizeFavorDelta(
      { favorDelta: [{ characterId: a.id, delta: Number.NaN }, { characterId: a.id, delta: Number.POSITIVE_INFINITY }] },
      runtime.getState(),
    );
    expect(dropped).toEqual([]);
  });

  it("同一 characterId 多条累加后再截断（防分条刷满）", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "老盐", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    // 小额累加：3 + 2 = 5
    const sum = sanitizeFavorDelta(
      {
        favorDelta: [
          { characterId: npc.id, delta: 3, reason: "帮了忙" },
          { characterId: npc.id, delta: 2, reason: "送了礼" },
        ],
      },
      runtime.getState(),
    );
    expect(sum).toHaveLength(1);
    expect(sum[0].delta).toBe(5);
    expect(sum[0].reason).toBe("帮了忙；送了礼");
    // 累加超上限也截断到 ±20
    const clamped = sanitizeFavorDelta(
      { favorDelta: [{ characterId: npc.id, delta: 8 }, { characterId: npc.id, delta: 9 }] },
      runtime.getState(),
    );
    expect(clamped[0].delta).toBe(17);
    // 累加后净变化为 0：不产出事件
    const zero = sanitizeFavorDelta(
      { favorDelta: [{ characterId: npc.id, delta: 4 }, { characterId: npc.id, delta: -4 }] },
      runtime.getState(),
    );
    expect(zero).toEqual([]);
  });

  it("reason 超长截断到 200 字", async () => {
    const npc = createNpcCharacter(world, runtime.timelineId, { name: "老盐", locationId: world.locations[0].id });
    await runtime.spawnCharacter(npc);
    const long = "守".repeat(300);
    const out = sanitizeFavorDelta({ favorDelta: [{ characterId: npc.id, delta: 1, reason: long }] }, runtime.getState());
    expect(out[0].reason).toBe(long.slice(0, 200));
    expect(out[0].reason).toHaveLength(200);
    // 缺省 reason 用兜底文案（仍进日志）
    const noReason = sanitizeFavorDelta({ favorDelta: [{ characterId: npc.id, delta: 1 }] }, runtime.getState());
    expect(noReason[0].reason.length).toBeGreaterThan(0);
  });
});
