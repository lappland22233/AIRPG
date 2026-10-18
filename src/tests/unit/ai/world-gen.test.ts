/**
 * 世界内容生成（AI 辅助创作）：
 * - 纯函数校验：地点（id 唯一与格式、名称/描述长度、类型白名单、危险度、连接必须指向已有/本次已接受地点）
 *   与 NPC（必须落在已有地点、阵营必须存在、等级钳制）
 * - 端到端（Mock API）：支离的 JSON（含代码围栏）也能解析；失败会落一条失败请求日志
 */

import { beforeEach, describe, expect, it, afterEach, vi } from "vitest";
import {
  generateLocations,
  normalizeGeneratedLocations,
  normalizeGeneratedNpcs,
} from "@/modules/ai/world-gen-service";
import { createEmptyWorld } from "@/modules/world/world-schema";
import { resetDatabase, testWorld } from "@/tests/helpers/engine-test-utils";
import { requestLogsRepository } from "@/db/repositories/request-logs-repository";
import type { AiConfig } from "@/types/ai";
import type { WorldDefinition } from "@/types";

let world: WorldDefinition;
const homeId = (): string => world.locations[0].id;

const config = (): AiConfig => ({
  id: "cfg-world-gen",
  providerName: "openai-compatible",
  apiBaseUrl: "https://api.example.com/v1",
  apiKeyStorage: "memory",
  modelName: "gpt-test",
  requestTimeoutMs: 5000,
  maxOutputTokens: 2000,
  temperature: 0.8,
  topP: 0.95,
  streaming: false,
  jsonMode: true,
  customHeaders: {},
  extraParams: {},
  modelProfile: {
    id: "p1", providerId: "openai-compatible", modelName: "gpt-test",
    supportsJsonMode: true, supportsPromptCaching: "unknown", supportsStreaming: true, currency: "USD",
  },
  cacheConfig: { supportsCaching: "unknown" },
  createdAt: Date.now(),
  updatedAt: Date.now(),
});

beforeEach(async () => {
  await resetDatabase();
  world = testWorld();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("地点生成结果的本地校验", () => {
  it("合法条目被采用：连接指向已有地点，未标起点时自动把第一个设为默认发现", () => {
    const result = normalizeGeneratedLocations(
      {
        locations: [
          { id: "loc-ash-plant", name: "灰烬工厂", description: "锈蚀的装配车间", type: "interior", dangerLevel: 4, connectFromId: homeId(), travelMinutes: 25 },
          { id: "loc-reed-flat", name: "芦苇滩", description: "湿地边缘的浅滩", type: "wilderness", dangerLevel: 2, connectFromId: "loc-ash-plant", travelMinutes: 40 },
        ],
      },
      world,
      5,
    );
    expect(result.locations.map((l) => l.id)).toEqual(["loc-ash-plant", "loc-reed-flat"]);
    expect(result.connections).toHaveLength(2);
    expect(result.connections[0]).toMatchObject({ fromId: homeId(), toId: "loc-ash-plant", travelMinutes: 25, bidirectional: true });
    expect(result.locations[0].discoveredByDefault).toBe(true);
    expect(result.notes.join("；")).toMatch(/默认发现/);
    expect(result.dropped).toHaveLength(0);
  });

  it("已有地点时：缺连接起点 / 起点不存在 / 指向自身 → 丢弃并给出原因", () => {
    const result = normalizeGeneratedLocations(
      {
        locations: [
          { id: "loc-a", name: "甲", description: "x", type: "town", dangerLevel: 1 },
          { id: "loc-b", name: "乙", description: "x", type: "town", dangerLevel: 1, connectFromId: "loc-nowhere" },
          { id: "loc-c", name: "丙", description: "x", type: "town", dangerLevel: 1, connectFromId: "loc-c" },
        ],
      },
      world,
      5,
    );
    expect(result.locations).toHaveLength(0);
    expect(result.dropped).toHaveLength(3);
    expect(result.dropped[0]).toMatch(/缺少连接起点/);
    expect(result.dropped[1]).toMatch(/连接起点不存在或指向自身/);
    expect(result.dropped[2]).toMatch(/连接起点不存在或指向自身/);
  });

  it("空世界（还没有地点）：允许第一个作为根，其余必须连接到本次已接受的地点", () => {
    const blank = createEmptyWorld("空世界");
    const result = normalizeGeneratedLocations(
      {
        locations: [
          { id: "loc-root", name: "营地", description: "起点", type: "wilderness", dangerLevel: 1, discoveredByDefault: true },
          { id: "loc-child", name: "废站", description: "沿铁轨两小时", type: "dungeon", dangerLevel: 5, connectFromId: "loc-root", travelMinutes: 90 },
        ],
      },
      blank,
      5,
    );
    expect(result.locations).toHaveLength(2);
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0]).toMatchObject({ fromId: "loc-root", toId: "loc-child" });
  });

  it("非法条目逐条丢弃：id 格式/重复、名称与描述过长、类型非法、危险度越界钳制", () => {
    const result = normalizeGeneratedLocations(
      {
        locations: [
          { id: "Loc Bad", name: "甲", description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-dup", name: "乙", description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-dup", name: "乙二", description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-longname", name: "名".repeat(31), description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-longdesc", name: "长描述", description: "描".repeat(401), type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-badtype", name: "类型错", description: "x", type: "spaceship", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-huge-danger", name: "危险度越界", description: "x", type: "dungeon", dangerLevel: 999, connectFromId: homeId() },
        ],
      },
      world,
      10,
    );
    expect(result.locations.map((l) => l.id)).toEqual(["loc-dup", "loc-huge-danger"]);
    // 危险度被钳制到 0-10
    expect(result.locations[1].dangerLevel).toBe(10);
    expect(result.dropped).toHaveLength(5);
    expect(result.dropped.join("；")).toMatch(/id 非法/);
    expect(result.dropped.join("；")).toMatch(/重复/);
    expect(result.dropped.join("；")).toMatch(/名称过长/);
    expect(result.dropped.join("；")).toMatch(/描述过长/);
    expect(result.dropped.join("；")).toMatch(/类型非法/);
  });

  it("条数上限生效，且不重复已有连接", () => {
    const existingPair = { fromId: homeId(), toId: world.locations[1].id };
    expect(world.connections.some((c) => c.fromId === existingPair.fromId && c.toId === existingPair.toId)).toBe(true);
    const result = normalizeGeneratedLocations(
      {
        locations: [
          { id: "loc-x", name: "甲", description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-y", name: "乙", description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
          { id: "loc-z", name: "丙", description: "x", type: "town", dangerLevel: 1, connectFromId: homeId() },
        ],
      },
      world,
      2,
    );
    expect(result.locations).toHaveLength(2);
    expect(result.connections).toHaveLength(2);
    expect(new Set(result.connections.map((c) => c.id)).size).toBe(2);
  });
});

describe("NPC 生成结果的本地校验", () => {
  it("合法条目被采用；阵营不存在则忽略该字段并记录说明", () => {
    const result = normalizeGeneratedNpcs(
      {
        npcs: [
          { id: "npc-scavenger", name: "拾荒者", description: "腰间挂着拆下的义体零件", locationId: homeId(), level: 3, factionId: "faction-not-exist" },
          { id: "npc-catgirl", name: "猫娘", description: "被烙上财产印记的适格体", locationId: world.locations[1].id, level: 12, factionId: world.factions[0]?.id },
        ],
      },
      world,
      6,
    );
    expect(result.npcs).toHaveLength(2);
    expect(result.npcs[0].level).toBe(3);
    expect(result.npcs[0].factionId).toBeUndefined();
    expect(result.npcs[1].level).toBe(10); // 钳制到 1-10
    expect(result.npcs[1].factionId).toBe(world.factions[0]?.id);
    expect(result.notes.join("；")).toMatch(/阵营不存在/);
  });

  it("地点不存在 / id 非法或重复 / 名称过长 → 丢弃", () => {
    const result = normalizeGeneratedNpcs(
      {
        npcs: [
          { id: "npc-ok", name: "甲", description: "x", locationId: homeId(), level: 1 },
          { id: "npc-ok", name: "甲二", description: "x", locationId: homeId(), level: 1 },
          { id: "bad id", name: "乙", description: "x", locationId: homeId(), level: 1 },
          { id: "npc-ghost", name: "丙", description: "x", locationId: "loc-nowhere", level: 1 },
          { id: "npc-long", name: "名".repeat(21), description: "x", locationId: homeId(), level: 1 },
        ],
      },
      world,
      6,
    );
    expect(result.npcs.map((n) => n.id)).toEqual(["npc-ok"]);
    expect(result.dropped).toHaveLength(4);
    expect(result.dropped.join("；")).toMatch(/重复/);
    expect(result.dropped.join("；")).toMatch(/id 非法/);
    expect(result.dropped.join("；")).toMatch(/所在地点不存在/);
    expect(result.dropped.join("；")).toMatch(/名称过长/);
  });

  it("世界里没有地点时全部拒绝并给出可执行提示", () => {
    const blank = createEmptyWorld("空世界");
    const result = normalizeGeneratedNpcs({ npcs: [{ id: "npc-a", name: "甲", description: "x", locationId: "loc-x", level: 1 }] }, blank, 6);
    expect(result.npcs).toHaveLength(0);
    expect(result.dropped[0]).toMatch(/还没有地点/);
  });
});

describe("端到端（Mock API）", () => {
  it("解析带代码围栏的 JSON，采用结果并写一条成功请求日志", async () => {
    // 世界已有地点时每个新地点都要有连接起点（否则会被守卫丢弃，见上一条用例）
    const payload = {
      locations: [
        { id: "loc-ash-yard", name: "灰烬堆场", description: "倒塌的龙门吊下堆满锈铁", type: "wilderness", dangerLevel: 3, discoveredByDefault: true, connectFromId: homeId(), travelMinutes: 15 },
        { id: "loc-flood-metro", name: "淹没地铁口", description: "半淹的通道里浮着油膜", type: "dungeon", dangerLevel: 6, connectFromId: "loc-ash-yard", travelMinutes: 30 },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: "```json\n" + JSON.stringify(payload) + "\n```" } }],
        usage: { prompt_tokens: 1200, completion_tokens: 300 },
      }), { status: 200, headers: { "Content-Type": "application/json" } })),
    );

    const result = await generateLocations({ world, config: config(), count: 2 });
    expect(result.locations.map((l) => l.id)).toEqual(["loc-ash-yard", "loc-flood-metro"]);
    // 两条连接：已有地点 → 灰烬堆场，灰烬堆场 → 淹没地铁口
    expect(result.connections).toHaveLength(2);
    expect(result.connections.map((c) => `${c.fromId}->${c.toId}`)).toEqual([
      `${homeId()}->loc-ash-yard`,
      "loc-ash-yard->loc-flood-metro",
    ]);
    expect(result.usage?.promptTokens).toBe(1200);
    expect(result.usage?.completionTokens).toBe(300);
    // 首次生成的第一个地点没有连接起点（世界已有地点时会被丢弃）——这里两个都有/是根，故不检查

    const logs = await requestLogsRepository.recent(world.id, 10);
    expect(logs.map((l) => `${l.status}/${l.promptVersion}/${l.turnId ?? "-"}`)).toEqual(["success/world-gen-v1/world-gen"]);
    expect(logs[0].promptVersion).toBe("world-gen-v1");
  });

  it("AI 返回非 JSON → 报可重试的错误，并落一条失败日志", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "抱歉，我不能这样做。" } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } })));

    await expect(generateLocations({ world, config: config(), count: 2 })).rejects.toThrow(/生成地点失败/);

    const logs = await requestLogsRepository.recent(world.id, 10);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("error");
    expect(logs[0].turnId).toBe("world-gen");
  });
});
