/**
 * AI 随剧情新增地点（LOCATION_ADDED）：
 * - 归约：新增地点 + 连接 + 位置运行时条目，且重复归约幂等（重放/快照叠加安全）
 * - 守卫：auto 层级也走完整复核，结构性非法（id/名称/类型/危险度/连接）被逐条剔除
 * - 持久化：快照序列化带上动态地点（否则快照之后的回放会丢失它们）
 * - 集成：落地后玩家可立即沿新连接前往新地点
 */

import { beforeEach, describe, expect, it } from "vitest";
import { uuid } from "@/db/uuid";
import {
  applyEvent,
  createEmptyState,
  deserializeState,
  serializeState,
  type GameState,
} from "@/modules/engine/game-state";
import { verifyProposalEvent } from "@/modules/engine/proposal-verifier";
import { GameRuntime } from "@/modules/engine/turn-pipeline";
import { worldsRepository } from "@/db/repositories/worlds-repository";
import { buildGrayHarborWorld } from "@/modules/world/templates/gray-harbor";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import type { GameEvent, ProposedEvent, WorldDefinition } from "@/types";

let world: WorldDefinition;
let state: GameState;
let playerId: string;
let homeLocationId: string;

function event(type: string, payload: Record<string, unknown>): GameEvent {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId: "turn-test",
    seq: state.lastEventSeq + 1,
    type,
    actorId: playerId,
    targetIds: [],
    payload,
    occurredAt: state.worldTime,
    sourceActionId: "action-test",
    rulesetVersion: state.rulesetVersion,
    importance: "A",
  };
}

/** 一条合法的新地点提议（可直接改字段构造非法用例） */
function locationProposal(overrides: Record<string, unknown> = {}): ProposedEvent {
  return {
    type: "LOCATION_ADDED",
    actorId: playerId,
    payload: {
      newLocationId: "loc-fog-warehouse",
      name: "雾中仓库",
      description: "码头尽头一间锁着的仓库，铁门上挂着生锈的潮汐教团徽记。",
      type: "interior",
      dangerLevel: 3,
      fromLocationId: homeLocationId,
      travelMinutes: 12,
      bidirectional: true,
      reason: "剧情推进到未知建筑",
      ...overrides,
    },
    reason: "AI 提议",
    importance: "A",
  };
}

describe("AI 动态新增地点（LOCATION_ADDED）", () => {
  beforeEach(async () => {
    await resetDatabase();
    world = testWorld();
    state = createEmptyState(world, "main");
    const { createPlayerCharacter } = await import("@/modules/engine/character-factory");
    const player = createPlayerCharacter(world, { name: "旅行者", startLocationId: world.locations[0].id });
    player.timelineId = state.timelineId;
    state.characters.set(player.id, player);
    playerId = player.id;
    homeLocationId = player.locationId;
  });

  it("归约：新增地点 + 双向连接 + 已发现的运行时条目", () => {
    applyEvent(state, event("LOCATION_ADDED", locationProposal().payload));

    const created = state.world.locations.find((l) => l.id === "loc-fog-warehouse");
    expect(created).toBeDefined();
    expect(created!.name).toBe("雾中仓库");
    expect(created!.discoveredByDefault).toBe(true);

    const conn = state.world.connections.find((c) => c.toId === "loc-fog-warehouse");
    expect(conn).toBeDefined();
    expect(conn!.fromId).toBe(homeLocationId);
    expect(conn!.bidirectional).toBe(true);

    const runtime = state.locationRuntime.get("loc-fog-warehouse");
    expect(runtime?.discovered).toBe(true);

    // 叠加层（随快照持久化的那一份）
    expect(state.dynamicLocations.map((l) => l.id)).toEqual(["loc-fog-warehouse"]);
    expect(state.dynamicConnections).toHaveLength(1);
  });

  it("归约幂等：同一事件重复归约不产生重复地点与连接（重放/叠加安全）", () => {
    const payload = locationProposal().payload;
    applyEvent(state, event("LOCATION_ADDED", payload));
    applyEvent(state, event("LOCATION_ADDED", payload));

    expect(state.world.locations.filter((l) => l.id === "loc-fog-warehouse")).toHaveLength(1);
    expect(state.world.connections.filter((c) => c.toId === "loc-fog-warehouse")).toHaveLength(1);
    expect(state.dynamicLocations).toHaveLength(1);
  });

  it("快照往返：动态地点与连接随序列化保留，且反序列化不重复叠加", () => {
    applyEvent(state, event("LOCATION_ADDED", locationProposal().payload));
    const serialized = serializeState(state);
    expect(serialized.addedLocations?.map((l) => l.id)).toEqual(["loc-fog-warehouse"]);

    // 用「作者原始世界文档」重建（快照路径：world 参数不含动态地点）
    const restored = deserializeState(serialized, testWorld(), "main");
    expect(restored.world.locations.some((l) => l.id === "loc-fog-warehouse")).toBe(true);
    expect(restored.world.connections.some((c) => c.toId === "loc-fog-warehouse")).toBe(true);
    expect(restored.dynamicLocations).toHaveLength(1);
    expect(restored.locationRuntime.has("loc-fog-warehouse")).toBe(true);

    // 再序列化 + 反序列化（叠加层已含该地点）仍只有一个
    const again = deserializeState(serializeState(restored), testWorld(), "main");
    expect(again.world.locations.filter((l) => l.id === "loc-fog-warehouse")).toHaveLength(1);
  });

  it("守卫：合法提议通过", () => {
    expect(verifyProposalEvent(locationProposal(), state).ok).toBe(true);
  });

  it("守卫：结构性问题逐条剔除（id/名称/描述/类型/危险度/连接/通行时间）", () => {
    const cases: Array<{ label: string; patch: Record<string, unknown>; expect: RegExp }> = [
      { label: "id 非法", patch: { newLocationId: "Loc Bad!" }, expect: /id 非法/ },
      { label: "id 与已有地点重复", patch: { newLocationId: homeLocationId }, expect: /已存在/ },
      { label: "名称为空", patch: { name: "   " }, expect: /缺少名称/ },
      { label: "名称过长", patch: { name: "很".repeat(31) }, expect: /名称过长/ },
      { label: "描述为空", patch: { description: "" }, expect: /缺少描述/ },
      { label: "描述过长", patch: { description: "描".repeat(401) }, expect: /描述过长/ },
      { label: "类型非法", patch: { type: "spaceship" }, expect: /类型非法/ },
      { label: "危险度越界", patch: { dangerLevel: 99 }, expect: /危险度/ },
      { label: "危险度非数", patch: { dangerLevel: "高" }, expect: /危险度/ },
      { label: "缺少连接起点", patch: { fromLocationId: "" }, expect: /必须指明连接起点/ },
      { label: "连接起点不存在", patch: { fromLocationId: "loc-nowhere" }, expect: /连接起点不存在|不存在的地点/ },
      // 自连接：新地点尚未落地，通用载荷地点引用检查先一步拒绝（同样是正确拒绝）
      { label: "自连接", patch: { fromLocationId: "loc-fog-warehouse" }, expect: /不能连接到自身|连接起点不存在|不存在的地点/ },
      { label: "通行时间为 0", patch: { travelMinutes: 0 }, expect: /通行时间/ },
      { label: "通行时间过大", patch: { travelMinutes: 99999 }, expect: /通行时间/ },
    ];
    for (const item of cases) {
      const result = verifyProposalEvent(locationProposal(item.patch), state);
      expect(result.ok, `${item.label} 应被拒绝`).toBe(false);
      expect(!result.ok && result.reason, item.label).toMatch(item.expect);
    }
  });

  it("集成：AI 提议批落地后玩家可沿新连接立即前往", async () => {
    const definition = buildGrayHarborWorld();
    definition.ruleset.time.weekly!.enabled = false;
    await worldsRepository.put(definition);
    const runtime = await GameRuntime.startNewGame(definition, {
      name: "旅行者",
      startLocationId: definition.locations[0].id,
      startingGold: 0,
    });
    const actorId = runtime.getPlayer()!.id;

    const result = await runtime.submitProposals({
      actionId: "ai-prop-loc-1",
      turnId: "turn-1",
      events: [
        {
          type: "LOCATION_ADDED",
          actorId,
          payload: {
            newLocationId: "loc-fog-warehouse",
            name: "雾中仓库",
            description: "码头尽头的仓库。",
            type: "interior",
            dangerLevel: 2,
            fromLocationId: definition.locations[0].id,
            travelMinutes: 10,
          },
          reason: "AI 提议",
          importance: "A",
        },
      ],
    });
    expect(result.committed).toBe(true);
    expect(runtime.getState().world.locations.some((l) => l.id === "loc-fog-warehouse")).toBe(true);

    // 沿新连接移动（走真实的 move 行动校验路径）
    const moved = await runtime.submit({ type: "move", actorId, parameters: { toLocationId: "loc-fog-warehouse" } });
    expect(moved.committed).toBe(true);
    expect(runtime.getPlayer()!.locationId).toBe("loc-fog-warehouse");

    // 重载（快照+增量回放路径）后地点仍在
    const reloaded = await GameRuntime.load(definition.id, runtime.timelineId);
    expect(reloaded!.getState().world.locations.some((l) => l.id === "loc-fog-warehouse")).toBe(true);
    expect(reloaded!.getState().dynamicLocations.map((l) => l.id)).toEqual(["loc-fog-warehouse"]);
  });
});
