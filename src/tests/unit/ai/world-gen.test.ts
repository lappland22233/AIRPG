/**
 * 世界内容生成（AI 辅助创作）：
 * - 纯函数校验：地点（id 唯一与格式、名称/描述长度、类型白名单、危险度、连接必须指向已有/本次已接受地点）
 *   与 NPC（必须落在已有地点、阵营必须存在、等级钳制）
 * - 端到端（Mock API）：支离的 JSON（含代码围栏）也能解析；失败会落一条失败请求日志
 */

import { beforeEach, describe, expect, it, afterEach, vi } from "vitest";
import {
  buildCompanionPrompt,
  buildLocationPrompt,
  buildNpcPrompt,
  generateCompanions,
  generateLocations,
  generateWorldFromBrief,
  buildItemPrompt,
  buildSkillPrompt,
  buildEndingPrompt,
  buildWeeklyQuestPrompt,
  generateItems,
  generateSkills,
  generateEndings,
  generateWeeklyQuests,
  normalizeGeneratedItems,
  normalizeGeneratedSkills,
  normalizeGeneratedEndings,
  normalizeGeneratedWeeklyQuests,
  normalizeGeneratedAttributes,
  normalizeGeneratedLocations,
  normalizeGeneratedNpcs,
  normalizeGeneratedQuests,
  normalizeWorldSkeleton,
} from "@/modules/ai/world-gen-service";
import { createEmptyWorld } from "@/modules/world/world-schema";
import { checkWorldLaunchable, validateWorld } from "@/modules/world";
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
  it("允许前向引用和多层依赖，按原始顺序输出地点与连接", () => {
    const result = normalizeGeneratedLocations({ locations: [
      { id: "loc-c", name: "丙", type: "town", connectFromId: "loc-a" },
      { id: "loc-a", name: "甲", type: "town", connectFromId: "loc-b" },
      { id: "loc-b", name: "乙", type: "town", connectFromId: homeId(), travelMinutes: 30 },
    ] }, world, 3);
    expect(result.locations.map(location => location.id)).toEqual(["loc-c", "loc-a", "loc-b"]);
    expect(result.connections.map(connection => [connection.fromId, connection.toId])).toEqual([
      ["loc-a", "loc-c"], ["loc-b", "loc-a"], [homeId(), "loc-b"],
    ]);
    expect(result.dropped).toEqual([]);
    expect(buildLocationPrompt(world, 3).user).toContain("本次生成的其它地点 id");
  });

  it("丢弃无法到达已有地点的循环、断链和其依赖，保留独立可达地点", () => {
    const result = normalizeGeneratedLocations({ locations: [
      { id: "loc-cycle-a", name: "环甲", type: "town", connectFromId: "loc-cycle-b" },
      { id: "loc-cycle-b", name: "环乙", type: "town", connectFromId: "loc-cycle-a" },
      { id: "loc-child", name: "断链下游", type: "town", connectFromId: "loc-bad" },
      { id: "loc-bad", name: "无效地点", type: "spaceship", connectFromId: homeId() },
      { id: "loc-good", name: "有效地点", type: "town", connectFromId: homeId() },
    ] }, world, 5);
    expect(result.locations.map(location => location.id)).toEqual(["loc-good"]);
    expect(result.dropped).toHaveLength(4);
    expect(result.connections).toHaveLength(1);
    expect(result.connections[0]).toMatchObject({ fromId: homeId(), toId: "loc-good" });
  });

  it("空世界保留开局根地点并允许其余地点前向引用", () => {
    const blank = createEmptyWorld("空世界");
    const prompt = buildLocationPrompt(blank, 3);
    const example = JSON.parse(prompt.user.split("\n").at(-1)!) as { locations: Array<Record<string, unknown>> };
    expect(example.locations[0]).not.toHaveProperty("connectFromId");
    expect(example.locations[0].discoveredByDefault).toBe(true);
    expect(prompt.system).toContain("不要解释、寒暄或 Markdown 代码块");
    const result = normalizeGeneratedLocations({ locations: [
      { id: "loc-root", name: "起点", type: "town", discoveredByDefault: true },
      { id: "loc-leaf", name: "终点", type: "dungeon", connectFromId: "loc-middle" },
      { id: "loc-middle", name: "中途", type: "wilderness", connectFromId: "loc-root" },
    ] }, blank, 3);
    expect(result.locations.map(location => location.id)).toEqual(["loc-root", "loc-leaf", "loc-middle"]);
    expect(result.connections.map(connection => [connection.fromId, connection.toId])).toEqual([["loc-middle", "loc-leaf"], ["loc-root", "loc-middle"]]);
    expect(result.dropped).toEqual([]);
  });

  it("空世界根地点排在后面也可解析，并默认发现根而不是依赖它的地点", () => {
    const blank = createEmptyWorld("空世界");
    const result = normalizeGeneratedLocations({ locations: [
      { id: "loc-leaf", name: "终点", type: "dungeon", connectFromId: "loc-root" },
      { id: "loc-root", name: "起点", type: "town" },
    ] }, blank, 2);
    expect(result.locations.map(location => location.id)).toEqual(["loc-leaf", "loc-root"]);
    expect(result.locations.find(location => location.id === "loc-root")?.discoveredByDefault).toBe(true);
    expect(result.locations.find(location => location.id === "loc-leaf")?.discoveredByDefault).toBe(false);
    expect(result.connections[0]).toMatchObject({ fromId: "loc-root", toId: "loc-leaf" });
  });

  it("空世界中没有根的循环和断链不会被当成开局地点", () => {
    const blank = createEmptyWorld("空世界");
    const result = normalizeGeneratedLocations({ locations: [
      { id: "loc-a", name: "甲", type: "town", connectFromId: "loc-b" },
      { id: "loc-b", name: "乙", type: "town", connectFromId: "loc-a" },
      { id: "loc-c", name: "丙", type: "town", connectFromId: "loc-missing" },
    ] }, blank, 3);
    expect(result.locations).toEqual([]);
    expect(result.connections).toEqual([]);
    expect(result.dropped).toHaveLength(3);
  });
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
  it("队友专用提示要求全部是队友，普通 NPC 提示仍保留 1–2 名队友", () => {
    const companion = buildCompanionPrompt(world, 4).user;
    expect(companion).toContain("每个角色都必须设为开局队友（isCompanion: true）");
    expect(companion).not.toContain("其中 **1-2 个设为开局队友**");
    expect(buildNpcPrompt(world, 4).user).toContain("其中 **1-2 个设为开局队友**");
  });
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

  it("NPC 扩展字段：个性提示词截断、初始关系钳制、初始队友标记与统计", () => {
    const result = normalizeGeneratedNpcs(
      {
        npcs: [
          {
            id: "npc-ally",
            name: "阿岚",
            description: "被捡回的猫娘",
            locationId: homeId(),
            level: 2,
            personality: "话".repeat(260),
            initialRelationship: { trust: 999, hostility: -999, respect: 5, favorability: "高" },
            isCompanion: true,
          },
          { id: "npc-other", name: "摊主", description: "", locationId: homeId(), personality: "爱打听消息" },
        ],
      },
      world,
      6,
    );
    expect(result.npcs).toHaveLength(2);
    const ally = result.npcs[0];
    expect(ally.personality?.length).toBe(200); // 截断
    expect(ally.initialRelationship).toEqual({ trust: 100, hostility: -100, respect: 5, favorability: undefined });
    expect(ally.isCompanion).toBe(true);
    // 未给 isCompanion 的角色不会被动变成队友
    expect(result.npcs[1].isCompanion).toBeUndefined();
    expect(result.npcs[1].initialRelationship).toBeUndefined();
    expect(result.notes.join("；")).toMatch(/个性提示词过长/);
    expect(result.notes.join("；")).toMatch(/其中 1 人被设为初始队友/);
  });

  it("专属入口：生成初始队友时即使模型漏勾 isCompanion 也会补上", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({
          npcs: [{ id: "npc-shy", name: "沉默的同伴", description: "话少", locationId: homeId(), level: 2, personality: "只在必要时开口。" }],
        }) } }],
      }), { status: 200, headers: { "Content-Type": "application/json" } })),
    );

    const result = await generateCompanions({ world, config: config(), count: 2 });
    expect(result.npcs).toHaveLength(1);
    expect(result.npcs[0].isCompanion).toBe(true);
  });

  it("队友请求实际发送一致的全部入队要求，并接受四名队友", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ npcs: Array.from({ length: 4 }, (_, i) => ({
        id: `npc-companion-${i}`, name: `队友${i}`, description: "愿意同行", locationId: homeId(), level: 1, isCompanion: true,
      })) }) } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await generateCompanions({ world, config: config(), count: 4 });
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as { messages: Array<{ role: string; content: string }> };
    const prompt = body.messages.find((message) => message.role === "user")!.content;
    expect(prompt).toContain("每个角色都必须设为开局队友（isCompanion: true）");
    expect(prompt).not.toContain("其中 **1-2 个设为开局队友**");
    expect(result.npcs).toHaveLength(4);
    expect(result.npcs.every(npc => npc.isCompanion)).toBe(true);
  });

  it("世界里没有地点时全部拒绝并给出可执行提示", () => {
    const blank = createEmptyWorld("空世界");
    const result = normalizeGeneratedNpcs({ npcs: [{ id: "npc-a", name: "甲", description: "x", locationId: "loc-x", level: 1 }] }, blank, 6);
    expect(result.npcs).toHaveLength(0);
    expect(result.dropped[0]).toMatch(/还没有地点/);
  });
});

describe("快捷建世界：世界骨架与任务校验", () => {
  it("按世界观设计核心属性刻度并允许两个额外属性，范围异常会安全收敛", () => {
    const base = createEmptyWorld("未命名世界");
    const notes: string[] = [];
    const attributes = normalizeGeneratedAttributes([
      { id: "strength", name: "体能", abbreviation: "体能", min: 0, max: 10, defaultValue: 4, description: "攀爬和近战", isPrimary: true },
      { id: "agility", name: "反应", abbreviation: "反应", min: 1, max: 2000, defaultValue: 12, description: "躲避危险", isPrimary: true },
      { id: "sanity", name: "理智", abbreviation: "SAN", min: 0, max: 100, defaultValue: 65, description: "抵御未知侵蚀", isPrimary: false },
      { id: "luck", name: "运气", abbreviation: "LUCK", min: 0, max: 20, defaultValue: 7, description: "偶然转机", isPrimary: false },
      { id: "fate", name: "命运", abbreviation: "FATE", min: 0, max: 20, defaultValue: 7, description: "超出上限会丢弃", isPrimary: false },
    ], base, notes);

    expect(attributes).toHaveLength(8);
    expect(attributes.find((attribute) => attribute.id === "strength")).toMatchObject({ name: "体能", min: 0, max: 10, defaultValue: 4, isPrimary: true });
    expect(attributes.find((attribute) => attribute.id === "agility")?.max).toBe(1000);
    expect(attributes.find((attribute) => attribute.id === "sanity")).toMatchObject({ min: 0, max: 100, defaultValue: 65, isPrimary: false });
    expect(notes.join("；")).toMatch(/最大值超出 0~1000/);
    expect(notes.join("；")).toMatch(/超过 2 项/);
  });

  it("骨架：合法字段采用；style 非法保留原值并记录；超长文本截断；空字段保留原设置", () => {
    const base = createEmptyWorld("未命名世界");
    const result = normalizeWorldSkeleton(
      {
        name: "灰烬纪元",
        description: "废墟与荒野之间的生存故事",
        era: "旧都市文明崩溃后第十七年",
        geography: "中央城区残余势力维持，边缘地带彻底失序",
        socialStructure: "生存优先：强者可随意占有物资与人口",
        style: "post_apocalyptic",
        lore: {
          history: ["晶核事故", "政权解体"],
          techLevel: "崩溃前水平；边缘地带几乎无电力",
          naturalLaws: ["食物与水极度稀缺"],
          supernaturalRules: ["无真正超自然力量"],
        },
        attributeDefinitions: base.attributeDefinitions,
      },
      base,
    );
    expect(result.patch.name).toBe("灰烬纪元");
    expect(result.patch.style).toBe("post_apocalyptic");
    expect(result.patch.attributeDefinitions).toHaveLength(6);
    expect(result.patch.lore.history).toEqual(["晶核事故", "政权解体"]);
    expect(result.notes).toHaveLength(0);

    const bad = normalizeWorldSkeleton(
      { name: "名".repeat(50), style: "steampunk", lore: { history: Array.from({ length: 9 }, (_, i) => `事件${i}`) } },
      base,
    );
    expect(bad.patch.name.length).toBe(40);
    expect(bad.patch.style).toBe(base.style);
    expect(bad.patch.description).toBe(base.description);
    expect(bad.patch.lore.history).toHaveLength(6);
    expect(bad.notes.join("；")).toMatch(/已截断/);
    expect(bad.notes.join("；")).toMatch(/不在可选值内/);
    expect(bad.notes.join("；")).toMatch(/条目过多/);
  });

  it("任务：阶段目标合并为扁平 objectives，成功条件注入内置条件，奖励钳制", () => {
    const world = testWorld();
    const result = normalizeGeneratedQuests(
      {
        quests: [
          {
            id: "quest-find-cat",
            title: "捡回的猫娘",
            description: "先把人带回去，再问清来路。",
            type: "main",
            stages: [
              { title: "回营地", description: "带她离开工业区", objectives: [{ objectiveId: "go-camp", description: "回到营地", type: "reach", targetId: world.locations[0].id, required: 1 }] },
              { title: "问来路", description: "她记得的碎片", objectives: [{ objectiveId: "talk-her", description: "与她交谈", type: "talk", targetId: "npc-missing", required: 1 }] },
            ],
            rewards: { experience: 9999, gold: 9999 },
          },
        ],
      },
      { ...world, npcs: [{ id: "npc-missing", name: "猫娘", description: "", locationId: world.locations[0].id }] },
      5,
    );
    expect(result.quests).toHaveLength(1);
    const quest = result.quests[0];
    expect(quest.type).toBe("main");
    expect(quest.stages).toHaveLength(2);
    expect(quest.objectives.map((o) => o.objectiveId)).toEqual(["go-camp", "talk-her"]);
    expect(quest.successConditions).toEqual([{ kind: "questObjectivesCompleted", questId: "quest-find-cat" }]);
    expect(quest.failureConditions).toEqual([]);
    expect(quest.rewards.experience).toBe(500);
    expect(Object.values(quest.rewards.currencies ?? {})[0]).toBe(300);
    expect(quest.repeatable).toBe(false);
    expect(quest.relatedLocations).toEqual([world.locations[0].id]);
    expect(quest.relatedCharacters).toEqual(["npc-missing"]);
  });

  it("任务：目标指向不存在的地点/NPC 被丢弃；非法类型与全部目标失效的整条任务被丢弃", () => {
    const world = testWorld();
    const result = normalizeGeneratedQuests(
      {
        quests: [
          {
            id: "quest-partial",
            title: "部分失效",
            description: "",
            type: "side",
            stages: [
              {
                title: "阶段",
                description: "",
                objectives: [
                  { objectiveId: "go-nowhere", description: "去不存在的地方", type: "reach", targetId: "loc-nowhere", required: 1 },
                  { objectiveId: "go-real", description: "去真实地点", type: "reach", targetId: world.locations[1].id, required: 1 },
                ],
              },
            ],
            rewards: { experience: 50 },
          },
          {
            id: "quest-broken",
            title: "全部失效",
            description: "",
            type: "side",
            stages: [{ title: "阶段", description: "", objectives: [{ objectiveId: "o1", description: "", type: "talk", targetId: "npc-nobody" }] }],
            rewards: { experience: 50 },
          },
          {
            id: "quest-weekly",
            title: "周任务",
            description: "",
            type: "weekly",
            stages: [{ title: "阶段", description: "", objectives: [{ objectiveId: "o2", description: "", type: "reach", targetId: world.locations[0].id }] }],
            rewards: { experience: 10 },
          },
          {
            id: "quest-badtype",
            title: "类型非法",
            description: "",
            type: "side",
            stages: [{ title: "阶段", description: "", objectives: [{ objectiveId: "o3", description: "", type: "teleport", targetId: world.locations[0].id }] }],
            rewards: { experience: 10 },
          },
        ],
      },
      world,
      5,
    );
    // 只有 quest-partial 存活（其余三条被整条丢弃）
    expect(result.quests.map((q) => q.id)).toEqual(["quest-partial"]);
    expect(result.quests[0].objectives.map((o) => o.objectiveId)).toEqual(["go-real"]);
    const reasons = result.dropped.join("；");
    expect(reasons).toMatch(/目标不存在/);
    expect(reasons).toMatch(/没有任何有效目标/);
    expect(reasons).toMatch(/周任务/);
    expect(reasons).toMatch(/目标类型非法/);
  });
});

describe("端到端（Mock API）", () => {
  it("快捷建世界：四次调用编排出可直接开玩的世界（校验与启动检查全通过）", async () => {
    const base = createEmptyWorld("未命名世界");
    const responses: unknown[] = [
      // ① 世界设定
      {
        name: "灰烬拾荒纪",
        description: "在废墟与荒野的交界处靠捡拾与彼此活下去。",
        era: "旧都市文明崩溃后第十七年",
        geography: "灰城以南：废弃工业区与湿地森林交界带",
        socialStructure: "生存优先，强者占有物资与人口",
        style: "post_apocalyptic",
        lore: {
          history: ["晶核事故导致能源网崩溃", "适配体被强制登记为奴隶", "政权解体，登记记录被销毁"],
          techLevel: "崩溃前水平；边缘地带几乎无电力",
          naturalLaws: ["食物与水极度稀缺", "夜晚气温骤降，变异生物活跃"],
          supernaturalRules: ["无真正超自然力量；忠诚烙印是激素调控残留"],
        },
      },
      // ② 地点（空世界：首个作为根节点，无需连接起点）
      {
        locations: [
          { id: "loc-camp", name: "废弃营地", description: "半塌的仓库，勉强能挡风。", type: "interior", dangerLevel: 2, discoveredByDefault: true },
          { id: "loc-yard", name: "锈铁堆场", description: "拾荒者交换零件的空地。", type: "wilderness", dangerLevel: 3, connectFromId: "loc-camp", travelMinutes: 25 },
        ],
      },
      // ③ NPC（必须落在上面生成的地点）
      {
        npcs: [
          { id: "npc-catgirl", name: "猫娘", description: "被烙印为财产的适配体，警惕又依赖。", locationId: "loc-camp", level: 2 },
          { id: "npc-scavenger", name: "老拾荒者", description: "知道哪条路线夜里不能走。", locationId: "loc-yard", level: 3 },
        ],
      },
      // ④ 任务（目标引用真实地点/NPC）
      {
        quests: [
          {
            id: "quest-survive",
            title: "活下去",
            description: "先找到能过夜的地方，再去堆场换点补给。",
            type: "main",
            stages: [
              { title: "落脚", description: "回到废弃营地", objectives: [{ objectiveId: "go-camp", description: "返回营地", type: "reach", targetId: "loc-camp", required: 1 }] },
              { title: "补给", description: "去堆场见拾荒者", objectives: [{ objectiveId: "talk-scav", description: "与老拾荒者交谈", type: "talk", targetId: "npc-scavenger", required: 1 }] },
            ],
            rewards: { experience: 180, gold: 60 },
          },
        ],
      },
    ];
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const payload = responses[Math.min(call, responses.length - 1)];
        call += 1;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 400, completion_tokens: 150 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const result = await generateWorldFromBrief({
      brief: "一名被遗弃的猫娘奴隶被主人公捡回，两人在废墟与荒野交界处勉强活下去。",
      base,
      config: config(),
      locationCount: 2,
      npcCount: 2,
      questCount: 1,
    });

    // 四步都产出了内容
    expect(result.steps).toHaveLength(4);
    expect(result.world.name).toBe("灰烬拾荒纪");
    expect(result.world.locations.map((l) => l.id)).toEqual(["loc-camp", "loc-yard"]);
    expect(result.world.connections).toHaveLength(1);
    expect(result.world.npcs?.map((n) => n.id)).toEqual(["npc-catgirl", "npc-scavenger"]);
    expect(result.world.quests.map((q) => q.id)).toEqual(["quest-survive"]);
    expect(result.usage.promptTokens).toBe(1600);

    // 关键：生成的世界必须可用——通过世界校验与启动检查（否则「快捷创建」等于废功能）
    expect(validateWorld(result.world).errors).toEqual([]);
    expect(checkWorldLaunchable(result.world).ok).toBe(true);

    // 四次调用各留一条用量记录
    const logs = await requestLogsRepository.recent(base.id, 10);
    expect(logs).toHaveLength(4);
    expect(logs.every((l) => l.status === "success" && l.promptVersion === "world-gen-v3")).toBe(true);
    expect(logs.every((l) => l.diagnostics?.prompt.length === 2 && l.diagnostics.responseText.length > 0)).toBe(true);
    expect(logs.find((log) => log.diagnostics?.localParse.includes("世界骨架规范化"))?.diagnostics?.localParse).toContain("玩家属性");
  });

  it("快捷建世界：某一步失败即整体抛出（草稿不被写入半成品）", async () => {
    const base = createEmptyWorld("未命名世界");
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        // 第 1 步（世界设定）成功，第 2 步（地点）返回不可解析内容
        const content = call === 1
          ? JSON.stringify({ name: "半成品", description: "", era: "", geography: "", socialStructure: "", style: "fantasy", lore: {} })
          : "对不起，我做不到。";
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    await expect(
      generateWorldFromBrief({ brief: "测试", base, config: config(), locationCount: 2, npcCount: 2, questCount: 1 }),
    ).rejects.toThrow(/生成地点失败/);
    // base 未被修改（编排只作用于内部副本）
    expect(base.locations).toHaveLength(0);
    expect(base.name).toBe("未命名世界");
  });

  it("解析带代码围栏的 JSON，采用结果并写一条成功请求日志", async () => {
    // 世界已有地点时每个新地点都要有连接起点（否则会被守卫丢弃，见上一条用例）
    const payload = {
      locations: [
        { id: "loc-ash-yard", name: "灰烬堆场", description: "倒塌的龙门吊下堆满锈铁", type: "wilderness", dangerLevel: 3, discoveredByDefault: true, connectFromId: homeId(), travelMinutes: 15 },
        { id: "loc-flood-metro", name: "淹没地铁口", description: "半淹的通道里浮着油膜", type: "dungeon", dangerLevel: 6, connectFromId: "loc-ash-yard", travelMinutes: 30 },
      ],
    };
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({
        choices: [{ message: { content: "```json\n" + JSON.stringify(payload) + "\n```" } }],
        usage: { prompt_tokens: 1200, completion_tokens: 300 },
      }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await generateLocations({ world, config: { ...config(), reasoningEffort: "low", taskReasoningEffort: { worldGen: "high" }, taskMaxOutputTokens: { worldGen: 12000 } }, count: 2 });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).max_tokens).toBe(12000);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).reasoning_effort).toBe("high");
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
    expect(logs.map((l) => `${l.status}/${l.promptVersion}/${l.turnId ?? "-"}`)).toEqual(["success/world-gen-v3/world-gen"]);
    expect(logs[0].promptVersion).toBe("world-gen-v3");
  });

  it("AI 返回非 JSON → 报可重试的错误，并落一条失败日志", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "抱歉，我不能这样做。" } }], usage: { prompt_tokens: 100, completion_tokens: 20 },
    }), { status: 200, headers: { "Content-Type": "application/json" } })));

    await expect(generateLocations({ world, config: config(), count: 2 })).rejects.toThrow(/生成地点失败/);

    const logs = await requestLogsRepository.recent(world.id, 10);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("error");
    expect(logs[0].turnId).toBe("world-gen");
    expect(logs[0].usage).toMatchObject({ promptTokens: 100, completionTokens: 20 });
  });
});

describe("物品生成与校验", () => {
  it("规范化物品：正确分配分类、稀有度、装备插槽与属性加成", () => {
    const raw = {
      items: [
        {
          id: "item-rusty-blade",
          name: "生锈铁剑",
          category: "weapon",
          rarity: "common",
          description: "一把带有锈迹的单手短剑",
          equipSlot: "main_hand",
          equipmentBonuses: { [world.attributeDefinitions[0].id]: 5 },
          buyPrice: 20,
          sellPrice: 10,
        },
        {
          id: "item-healing-salve",
          name: "止血草膏",
          category: "consumable",
          rarity: "common",
          description: "涂抹伤口能缓慢止血",
          buyPrice: 15,
        },
        {
          id: "INVALID_ID!!!",
          name: "坏格式",
        },
      ],
    };
    const result = normalizeGeneratedItems(raw, world, 3);
    expect(result.items).toHaveLength(2);
    expect(result.items[0].id).toBe("item-rusty-blade");
    expect(result.items[0].equipSlot).toBe("main_hand");
    expect(result.items[0].useEffects).toEqual([{ kind: "attributeBonus", attribute: world.attributeDefinitions[0].id, amount: 5, temporary: false }]);
    expect(result.items[1].consumable).toBe(true);
    expect(result.items[1].useEffects).toEqual([{ kind: "heal", amount: 20 }]);
    expect(result.dropped).toHaveLength(1);
    expect(buildItemPrompt(world, 2).user).toContain("装备属性加成只能使用");
  });

  it("B5：物品提示词动态插值的枚举/范围与 normalizeGeneratedItems 校验同源一致", () => {
    const prompt = buildItemPrompt(world, 2).user;
    // 提示词必须列出校验器接受的全部枚举（同源常量 ITEM_CATEGORIES / ITEM_RARITIES / ITEM_EQUIP_SLOTS）
    for (const category of ["weapon", "armor", "accessory", "consumable", "material", "quest", "misc"]) {
      expect(prompt).toContain(category);
    }
    for (const rarity of ["common", "uncommon", "rare", "epic", "legendary", "unique"]) {
      expect(prompt).toContain(rarity);
    }
    for (const slot of ["main_hand", "off_hand", "head", "body", "legs", "feet", "accessory"]) {
      expect(prompt).toContain(slot);
    }
    // equipmentBonuses 范围与校验常量一致（EQUIPMENT_BONUS_MIN=1 / EQUIPMENT_BONUS_MAX=50）
    expect(prompt).toContain("1-50");
    // 提示词声明的边界值（最高稀有度 legendary + 加成上限 50）确实被校验器原样接受，
    // 一旦提示词与校验常量漂移（如提示 1-50 但校验裁剪到 20），此断言即失败。
    const attr = world.attributeDefinitions[0].id;
    const edge = normalizeGeneratedItems(
      { items: [{ id: "item-edge", name: "传奇之刃", category: "weapon", rarity: "legendary", description: "传说级武器", equipSlot: "main_hand", equipmentBonuses: { [attr]: 50 }, buyPrice: 20 }] },
      world,
      5,
    );
    expect(edge.items).toHaveLength(1);
    expect(edge.items[0].useEffects).toEqual([{ kind: "attributeBonus", attribute: attr, amount: 50, temporary: false }]);
  });
});

describe("技能生成与校验", () => {
  it("规范化主动技能：分配消耗、冷却与效果，并默认选取初始技能", () => {
    const raw = {
      skills: [
        {
          id: "skill-power-strike",
          name: "重击",
          description: "奋力一击，造成额外伤害",
          target: "enemy",
          cost: { resource: "stamina", amount: 15 },
          cooldownTurns: 1,
          damageMultiplier: "1.5",
          effects: [{ kind: "damage", amount: 30, damageType: "physical" }],
        },
        {
          id: "skill-first-aid",
          name: "应急包扎",
          description: "简单处理伤势",
          target: "self",
          cost: { resource: "mp", amount: 10 },
          effects: [{ kind: "heal", amount: 25 }],
        },
      ],
    };
    const result = normalizeGeneratedSkills(raw, world, 2);
    expect(result.skills).toHaveLength(2);
    expect(result.skills[0].type).toBe("active");
    expect(result.skills[0].target).toBe("enemy");
    expect(result.skills[0].effects?.[0]).toEqual({ kind: "damage", amount: 30, damageType: "physical" });
    expect(result.initialSkills).toEqual([{ skillId: "skill-power-strike", level: 1 }, { skillId: "skill-first-aid", level: 1 }]);
    expect(buildSkillPrompt(world, 2).user).toContain("主动技能");
  });
});

describe("结局与周常任务生成与校验", () => {
  it("规范化结局：正确生成结局及对应的触发条件", () => {
    const raw = {
      endings: [
        {
          id: "ending-dawn-new",
          name: "破晓之时",
          description: "危机彻底化解，黎明升起。",
          isGoodEnding: true,
          conditions: [{ kind: "questStatus", questId: world.quests[0]?.id, status: "completed" }],
        },
      ],
    };
    const result = normalizeGeneratedEndings(raw, world);
    expect(result.endings).toHaveLength(1);
    expect(result.endings[0].name).toBe("破晓之时");
    expect(result.endings[0].isGoodEnding).toBe(true);
    expect(result.endingConditions).toHaveLength(1);
    expect(result.endingConditions[0].endingId).toBe("ending-dawn-new");
    expect(buildEndingPrompt(world).user).toContain("已有任务");
  });

  it("规范化周常任务：生成任务目标与引用检查", () => {
    const raw = {
      weeklyQuests: [
        {
          id: "weekly-patrol-yard",
          title: "清剿堆场",
          description: "每周清理堆场出没的游荡者",
          objectives: [
            { objectiveId: "obj-reach", description: "前往地点", type: "reach", targetId: homeId(), required: 1 },
          ],
          rewards: { experience: 100, gold: 50 },
        },
      ],
    };
    const result = normalizeGeneratedWeeklyQuests(raw, world, 2);
    expect(result.weeklyQuests).toHaveLength(1);
    expect(result.weeklyQuests[0].title).toBe("清剿堆场");
    expect(result.weeklyQuests[0].objectives[0].targetId).toBe(homeId());
    expect(buildWeeklyQuestPrompt(world, 2).user).toContain("周任务要求");
  });
});

describe("全流程 8 步世界生成 (generateWorldFromBrief)", () => {
  it("编排完整世界：涵盖世界观、地点、人物、物品、任务、技能、结局与周常池，生成后可启动游玩", async () => {
    const base = createEmptyWorld("未命名世界");
    const responses = [
      // 1) 设定
      { name: "星火纪元", description: "核冬后的废土世界", style: "post_apocalyptic" },
      // 2) 地点
      { locations: [
        { id: "loc-shelter", name: "避难所", description: "地下坚固掩体", type: "interior", dangerLevel: 1, discoveredByDefault: true },
        { id: "loc-ruins", name: "地表废墟", description: "被辐射风暴洗劫的遗址", type: "wilderness", dangerLevel: 3, connectFromId: "loc-shelter", travelMinutes: 30 },
      ] },
      // 3) NPC
      { npcs: [
        { id: "npc-engineer", name: "机械师", description: "掌管避难所水净化系统", locationId: "loc-shelter", level: 2 },
      ] },
      // 4) 物品
      { items: [
        { id: "item-wrench", name: "重型扳手", category: "weapon", rarity: "common", description: "既是工具也是防身利器", equipSlot: "main_hand", buyPrice: 20 },
        { id: "item-canned-food", name: "军用罐头", category: "consumable", rarity: "common", description: "提供基础热量", buyPrice: 10 },
      ] },
      // 5) 任务
      { quests: [
        {
          id: "quest-filter-repair",
          title: "净化滤芯",
          description: "前往地表废墟寻找备用净水滤芯",
          type: "main",
          stages: [
            { title: "探索废墟", description: "前往地表废墟", objectives: [{ objectiveId: "obj-1", description: "抵达地表废墟", type: "reach", targetId: "loc-ruins", required: 1 }] },
          ],
          rewards: { experience: 200, gold: 50 },
        },
      ] },
      // 6) 技能
      { skills: [
        { id: "skill-overclock", name: "设备过载", description: "临时激活机械潜能", target: "enemy", cost: { resource: "stamina", amount: 10 }, effects: [{ kind: "damage", amount: 25 }] },
      ] },
      // 7) 结局
      { endings: [
        { id: "ending-oasis", name: "绿洲重生", description: "净水系统全面恢复，避难所成为周边荒原的希望灯塔", isGoodEnding: true, conditions: [{ kind: "questStatus", questId: "quest-filter-repair", status: "completed" }] },
      ] },
      // 8) 周常任务池
      { weeklyQuests: [
        { id: "weekly-salvage", title: "定期拾荒", description: "每周去地表废墟收集可用零件", objectives: [{ objectiveId: "obj-w1", description: "前往废墟搜寻", type: "reach", targetId: "loc-ruins", required: 1 }], rewards: { experience: 100, gold: 40 } },
      ] },
    ];

    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        const payload = responses[Math.min(call, responses.length - 1)];
        call += 1;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify(payload) } }],
            usage: { prompt_tokens: 300, completion_tokens: 100 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }),
    );

    const result = await generateWorldFromBrief({
      brief: "核冬后的废土世界，幸存者在地底与地表废墟求生。",
      base,
      config: config(),
      locationCount: 2,
      npcCount: 1,
      questCount: 1,
      itemCount: 2,
      skillCount: 1,
      includeEndings: true,
      weeklyQuestCount: 1,
    });

    // 8 步全部产出
    expect(result.steps).toHaveLength(8);
    expect(result.world.name).toBe("星火纪元");
    expect(result.world.locations).toHaveLength(2);
    expect(result.world.npcs).toHaveLength(1);
    expect(result.world.items).toHaveLength(2);
    expect(result.world.quests).toHaveLength(1);
    expect(result.world.skills).toHaveLength(1);
    expect(result.world.initialSkills).toHaveLength(1);
    expect(result.world.endings).toHaveLength(1);
    expect(result.world.ruleset.endingConditions).toHaveLength(1);
    expect(result.world.weeklyQuestPool).toHaveLength(1);

    // 严格校验世界结构与启动检查
    expect(validateWorld(result.world).errors).toEqual([]);
    expect(checkWorldLaunchable(result.world).ok).toBe(true);
  });
});
