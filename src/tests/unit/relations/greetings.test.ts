/**
 * NPC 主动打招呼（buildGreetings）单元测试。
 *
 * 覆盖：五档台词差异、同一天同一 NPC 台词稳定（确定性）、限流（limit）、
 * 无 NPC 地点返回空、玩家不存在返回空。
 *
 * greetings 是纯函数（不写权威状态），故用最小 CharacterState 桩直接构造状态，
 * 不依赖数据库与回合管道。
 */

import { describe, expect, it } from "vitest";
import { buildGreetings } from "@/modules/relations/greetings";
import type { CharacterState, RelationshipState } from "@/types/character";

const LOC = "loc-test";
const PLAYER_ID = "player-1";
/** 一天的分钟数（time-engine：day = floor(worldTime / 1440) + 1） */
const MINUTES_PER_DAY = 24 * 60;

function makeNpc(id: string, locationId: string, favorability: number): CharacterState {
  const relationship: RelationshipState = {
    dimensions: { trust: 0, hostility: 0, respect: 0, affection: 0 },
    favorability,
    updatedAt: 0,
    sourceEventIds: [],
  };
  return {
    id,
    kind: "npc",
    alive: true,
    locationId,
    relationships: { [PLAYER_ID]: relationship },
  } as unknown as CharacterState;
}

function makePlayer(locationId: string): CharacterState {
  return {
    id: PLAYER_ID,
    kind: "player",
    alive: true,
    locationId,
    relationships: {},
  } as unknown as CharacterState;
}

function makeState(npcs: CharacterState[], options: { withPlayer?: boolean; worldTime?: number } = {}) {
  const characters = new Map<string, CharacterState>();
  if (options.withPlayer !== false) characters.set(PLAYER_ID, makePlayer(LOC));
  for (const npc of npcs) characters.set(npc.id, npc);
  return { characters, worldTime: options.worldTime ?? 0 };
}

describe("buildGreetings 五档台词差异", () => {
  it("五档好感度给出五种情绪与互不相同的台词", () => {
    // 好感度 → 档位：80 交心 / 40 熟络 / 0 平常 / -40 疏远 / -80 冷淡
    const cases = [
      { favor: 80, emotion: "欣喜" },
      { favor: 40, emotion: "友好" },
      { favor: 0, emotion: "平静" },
      { favor: -40, emotion: "冷淡" },
      { favor: -80, emotion: "厌恶" },
    ];
    const npcs = cases.map((c, i) => makeNpc(`npc-${i}`, LOC, c.favor));
    const lines = buildGreetings(makeState(npcs), LOC, 5);
    expect(lines).toHaveLength(5);
    expect(lines.map((l) => l.emotion)).toEqual(cases.map((c) => c.emotion));
    // 同一时刻五档台词两两不同
    expect(new Set(lines.map((l) => l.text)).size).toBe(5);
    for (const line of lines) expect(line.text.length).toBeGreaterThan(0);
  });

  it("五档台词池互不重叠（跨天采样验证档间差异）", () => {
    const favors = [80, 40, 0, -40, -80];
    const pools: Array<Set<string>> = [];
    for (const favor of favors) {
      const texts = new Set<string>();
      // 同一 NPC 不同天 → 哈希取模覆盖整池
      for (let day = 1; day <= 30; day++) {
        const state = makeState([makeNpc("npc-pool", LOC, favor)], { worldTime: (day - 1) * MINUTES_PER_DAY });
        for (const line of buildGreetings(state, LOC)) texts.add(line.text);
      }
      expect(texts.size).toBeGreaterThan(0);
      pools.push(texts);
    }
    for (let i = 0; i < pools.length; i++) {
      for (let j = i + 1; j < pools.length; j++) {
        const overlap = [...pools[i]].filter((t) => pools[j].has(t));
        expect(overlap).toEqual([]);
      }
    }
  });
});

describe("buildGreetings 确定性", () => {
  it("同一天同一 NPC 台词稳定（调两次结果相同）", () => {
    const state = makeState([makeNpc("npc-stable", LOC, 50)]);
    const first = buildGreetings(state, LOC, 3);
    const second = buildGreetings(state, LOC, 3);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
    // 同一天内时间流逝（分钟推进）也不换词
    const laterSameDay = buildGreetings({ ...state, worldTime: 60 }, LOC, 3);
    expect(laterSameDay).toEqual(first);
  });
});

describe("buildGreetings 限流", () => {
  it("limit 生效：最多返回 limit 句，默认 3 句，limit<=0 不招呼", () => {
    const npcs = [1, 2, 3, 4].map((i) => makeNpc(`npc-limit-${i}`, LOC, 0));
    const state = makeState(npcs);
    expect(buildGreetings(state, LOC, 2)).toHaveLength(2);
    expect(buildGreetings(state, LOC)).toHaveLength(3);
    expect(buildGreetings(state, LOC, 0)).toEqual([]);
    expect(buildGreetings(state, LOC, -1)).toEqual([]);
  });
});

describe("buildGreetings 空结果", () => {
  it("无 NPC 的地点返回空", () => {
    // NPC 全在别的地点
    const state = makeState([makeNpc("npc-away", "loc-other", 80)]);
    expect(buildGreetings(state, LOC, 3)).toEqual([]);
  });

  it("玩家不存在返回空（无法判定好感度方向）", () => {
    const state = makeState([makeNpc("npc-only", LOC, 80)], { withPlayer: false });
    expect(buildGreetings(state, LOC, 3)).toEqual([]);
  });

  it("死亡的 NPC 不打招呼", () => {
    const dead = makeNpc("npc-dead", LOC, 80);
    (dead as { alive: boolean }).alive = false;
    expect(buildGreetings(makeState([dead]), LOC, 3)).toEqual([]);
  });
});
