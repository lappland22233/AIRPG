/** 内置世界模板：灰烬公路·盐线镇（末世 · 商路生存） */

import { uuid } from "@/db/uuid";
import {
  DEFAULT_ATTRIBUTES,
  createDefaultMemoryConfig,
  createDefaultNarrativeConfig,
  createDefaultRuleset,
  WORLD_SCHEMA_VERSION,
} from "../world-schema";
import type { WorldDefinition, WorldTemplate } from "@/types";

export function buildSaltRoadWorld(): WorldDefinition {
  const now = Date.now();
  const stamp = uuid();
  const loc = { town: uuid(), cistern: uuid(), market: uuid(), farm: uuid(), highway: uuid(), shelter: uuid() };
  const factionTown = uuid();
  const factionCaravan = uuid();
  const clsScout = uuid();
  const clsMechanic = uuid();
  const raceLocal = uuid();
  const raceDrifter = uuid();
  const skillShot = uuid();
  const skillPatch = uuid();
  const itemRifle = uuid();
  const itemFilter = uuid();
  const itemManifest = uuid();
  const itemCanteen = uuid();
  const questRadio = uuid();
  const questWater = uuid();
  const questCaravan = uuid();
  const npcRadio = uuid();
  const npcKeeper = uuid();
  const npcDriver = uuid();

  return {
    id: uuid(),
    name: "灰烬公路·盐线镇",
    description: "大旱后的内陆商路沿着一条干涸盐湖延伸。盐线镇有水、有修车棚，也有一套谁都不完全信任的配给账。镇外的车队不断带来药品、零件和坏消息。玩家可以护送商队、经营据点、搜寻旧世界设备、做调停人，或独自穿过公路；这里没有必须完成的救世任务。",
    era: "旱灾后第 28 年",
    geography: "盐线镇、地下蓄水池、风泵农场、旧国道与山口避难站",
    socialStructure: "镇民互助会管理饮水，商队联合会控制长途运输，沿途小据点以交易与人情维系",
    style: "post_apocalyptic",
    lore: {
      history: [
        "连续十年的旱灾使旧河道干涸，最早的盐线镇居民在地下蓄水池旁搭起棚屋。",
        "五年前一支车队失联后，镇民与商队联合会签下了互保约定。",
        "最近三个月，山口旧中继台开始在夜间亮灯，但没有人承认去过那里。",
      ],
      naturalLaws: ["淡水、燃料、药品和轮胎都需要真实来源", "沙暴会改变路线，远行前应准备路线、补给与退路"],
      techLevel: "灾后拼装工业：燃油车辆、风泵、简易无线电和有限电力",
      supernaturalRules: ["没有已证实的超自然现象；旧世界传闻需经调查验证"],
    },
    story: {
      premise: "盐线镇不是等着被拯救的废土关卡，而是一处有人经营、谈价、争水、修车和养家的路边据点。商路每天带来工作，也把风险和外界的变化带进镇里。",
      centralConflict: "水源有限，公路又无法被任何一方独占。镇民互助会要保障本地生活，商队联合会要维持通行与利润；两边都需要彼此，也都担心被对方控制。",
      canon: [
        "盐线镇有可用但有限的地下水，镇民依靠配给、风泵和商路补给生活。",
        "沙暴会在不同时间封住不同道路，没有角色能保证整条公路始终安全。",
        "旧中继台发出的灯号是真实信号，信号是否求救、诱饵或故障尚未确定。",
        "灾后社区和商队各有内部分歧；玩家的身份、目标和阵营选择都未预设。",
      ],
      milestones: [
        { id: "sr-water-ledger", title: "水账本", situation: "蓄水池的账目与实测水位对不上，管井工、镇民代表和运水车队各自掌握一部分信息。" },
        { id: "sr-road-signal", title: "山口灯号", situation: "旧中继台在沙暴后重复亮起。玩家可以追查、修理、交易这条线索，也可以把精力放在更近的生计问题上。", questId: questRadio },
        { id: "sr-caravan-debt", title: "车队欠账", situation: "一支车队带着药品抵达，却要求用未来的运水额度抵债；交易会影响双方今后的信任。" },
        { id: "sr-shelter-route", title: "避难站路线", situation: "山口避难站有旧地图和未拆封的工具箱，沿途路况、沙暴和车队关系会影响能否安全抵达。" },
        { id: "sr-next-season", title: "下一场旱季", situation: "无论中继台信号是否找到来源，镇子都要继续修风泵、安排水配额、迎接车队并处理新的生存选择。" },
      ],
      divergencePolicy: "中继台是可选的长期线索，不要求玩家担任救世主。玩家可以跑商、护送、修车、打猎、谈判、管理镇务或自行远行；世界变化应由水量、物资、路况和已兑现的人情推动，不以突然出现的危机把玩家拉回预设路线。一次谜题结束不等于冒险结束。",
    },
    ruleset: createDefaultRuleset(),
    attributeDefinitions: DEFAULT_ATTRIBUTES.map((a) => ({ ...a })),
    initialSkills: [{ skillId: skillShot, level: 1 }, { skillId: skillPatch, level: 1 }],
    skills: [
      { id: skillShot, name: "短点射", description: "用少量弹药控制近距离威胁。", type: "active", target: "enemy", cooldownTurns: 1, maxLevel: 10, cost: { resource: "stamina", amount: 2 }, damageMultiplier: "1.4" },
      { id: skillPatch, name: "现场包扎", description: "用干净布料和药膏处理伤势。", type: "active", target: "ally", cooldownTurns: 2, maxLevel: 5, cost: { resource: "mp", amount: 3 }, effects: [{ kind: "heal", amount: "10 + 2 * level" }] },
    ],
    classes: [
      { id: clsScout, name: "公路斥候", description: "熟悉风向、轮胎痕迹和临时绕行路线。", primaryAttributes: ["perception", "agility"], growthCurve: { perception: 1.2, agility: 1.1 } },
      { id: clsMechanic, name: "废土技师", description: "能从废件堆里修出还能跑一季的机器。", primaryAttributes: ["intelligence", "strength"], growthCurve: { intelligence: 1.2, strength: 1.1 } },
    ],
    races: [
      { id: raceLocal, name: "盐线镇民", description: "熟悉镇里的水井、换物习惯与旧人情。", attributeModifiers: { constitution: 1 }, traits: ["当地关系"] },
      { id: raceDrifter, name: "流动旅人", description: "在多处聚落之间长大，懂得快速打包和读懂陌生人的交易暗示。", attributeModifiers: { agility: 1, charisma: 1 }, traits: ["路途经验"] },
    ],
    locations: [
      { id: loc.town, name: "盐线镇", description: "低矮棚屋围着水塔搭建，修车棚和公告板是镇上最热闹的地方。", type: "town", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.cistern, name: "地下蓄水池", description: "旧泵房改成的储水站，值班表、配给牌和水位尺各有各的说法。", type: "interior", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.market, name: "路边集市", description: "商队临时扎营后形成的交换区，价格随水量和天气变化。", type: "interior", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.farm, name: "风泵农场", description: "用风车抽取浅层苦水，农户正寻找能延长滤芯寿命的办法。", type: "wilderness", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.highway, name: "旧国道盐段", description: "路面被盐壳和沙丘覆盖，废车里可能有货，也可能还留着主人。", type: "wilderness", dangerLevel: 4, discoveredByDefault: false },
      { id: loc.shelter, name: "山口避难站", description: "建在公路隧道入口的旧避难站，中继天线在夜间偶尔亮起。", type: "special", dangerLevel: 5, discoveredByDefault: false },
    ],
    connections: [
      { id: uuid(), fromId: loc.town, toId: loc.cistern, travelMinutes: 5, bidirectional: true },
      { id: uuid(), fromId: loc.town, toId: loc.market, travelMinutes: 4, bidirectional: true },
      { id: uuid(), fromId: loc.town, toId: loc.farm, travelMinutes: 20, bidirectional: true },
      { id: uuid(), fromId: loc.market, toId: loc.highway, travelMinutes: 45, bidirectional: true },
      { id: uuid(), fromId: loc.highway, toId: loc.shelter, travelMinutes: 70, bidirectional: true },
    ],
    factions: [
      { id: factionTown, name: "盐线互助会", description: "由井管工、农户和镇民代表组成，靠轮值与配给维持秩序。", defaultRelation: 10, relationsToOtherFactions: { [factionCaravan]: 5 } },
      { id: factionCaravan, name: "商队联合会", description: "松散的运输与护卫网络，提供货物、消息和跨聚落通路。", defaultRelation: 0, relationsToOtherFactions: { [factionTown]: 5 } },
    ],
    items: [
      { id: itemRifle, name: "旧式猎枪", category: "武器", description: "枪托裂过又被铜线缠紧，弹药不容易补充。", rarity: "common", weight: 3, maxStack: 1, buyPrice: 80, sellPrice: 25, currencyId: stamp, equipSlot: "main_hand", durabilityMax: 35, unique: false, tradeable: true, droppable: true, consumable: false },
      { id: itemFilter, name: "滤芯", category: "消耗品", description: "一次性净水滤芯，能让一小批苦水变得可饮用。", rarity: "common", weight: 0.5, maxStack: 5, buyPrice: 20, sellPrice: 6, currencyId: stamp, consumable: true, unique: false, tradeable: true, droppable: true },
      { id: itemManifest, name: "中继台巡检簿", category: "任务物品", description: "记录着旧中继台维护日期的纸本，最近几页被撕走。", rarity: "uncommon", weight: 0.2, maxStack: 1, currencyId: stamp, unique: true, tradeable: false, droppable: false, consumable: false },
      { id: itemCanteen, name: "金属水壶", category: "工具", description: "能保温的旧水壶，盖子上刻着几个不同聚落的记号。", rarity: "common", weight: 0.8, maxStack: 1, buyPrice: 18, sellPrice: 5, currencyId: stamp, equipSlot: "trinket", unique: false, tradeable: true, droppable: true, consumable: false },
    ],
    currencies: [{ id: stamp, name: "配给券", symbol: "水", exchangeRateToBase: 1 }],
    quests: [
      {
        id: questRadio, title: "山口的灯号", description: "弄清旧中继台为何重新亮起。你可以按线索调查，也可以先做别的事，灯号不会替你决定优先级。", type: "main", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "核实信号", description: "从镇里记录与山口现场拼出可靠判断。", objectives: [
          { objectiveId: "sr-talk-radio", description: "向无线电员了解收到的灯号", type: "talk", targetId: npcRadio, required: 1 },
          { objectiveId: "sr-reach-shelter", description: "抵达山口避难站", type: "reach", targetId: loc.shelter, required: 1 },
          { objectiveId: "sr-find-ledger", description: "找到中继台巡检簿", type: "collect", targetId: itemManifest, required: 1 },
        ] }],
        objectives: [
          { objectiveId: "sr-talk-radio", description: "向无线电员了解收到的灯号", type: "talk", targetId: npcRadio, required: 1 },
          { objectiveId: "sr-reach-shelter", description: "抵达山口避难站", type: "reach", targetId: loc.shelter, required: 1 },
          { objectiveId: "sr-find-ledger", description: "找到中继台巡检簿", type: "collect", targetId: itemManifest, required: 1 },
        ],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questRadio }], failureConditions: [], rewards: { experience: 280, currencies: { [stamp]: 90 } }, relatedCharacters: [npcRadio], relatedLocations: [loc.town, loc.shelter],
      },
      {
        id: questWater, title: "谁的水份额", description: "两户人家都拿出旧配给牌，声称蓄水池欠了自己一份水。先查清记录，再决定是否调解。", type: "side", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "核对配给", description: "了解水池记录和当事人的说法。", objectives: [
          { objectiveId: "sr-cistern", description: "前往地下蓄水池", type: "reach", targetId: loc.cistern, required: 1 },
          { objectiveId: "sr-talk-keeper", description: "向管井工询问配给记录", type: "talk", targetId: npcKeeper, required: 1 },
        ] }],
        objectives: [
          { objectiveId: "sr-cistern", description: "前往地下蓄水池", type: "reach", targetId: loc.cistern, required: 1 },
          { objectiveId: "sr-talk-keeper", description: "向管井工询问配给记录", type: "talk", targetId: npcKeeper, required: 1 },
        ],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questWater }], failureConditions: [], rewards: { experience: 80, currencies: { [stamp]: 25 } }, relatedCharacters: [npcKeeper], relatedLocations: [loc.cistern],
      },
      {
        id: questCaravan, title: "迟到的车队", description: "商队过了约定时间仍未到镇。去旧国道确认状况，再由你决定是救援、追回货物还是带回消息。", type: "side", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "上路查看", description: "寻找车队留下的痕迹。", objectives: [{ objectiveId: "sr-reach-road", description: "前往旧国道盐段", type: "reach", targetId: loc.highway, required: 1 }] }],
        objectives: [{ objectiveId: "sr-reach-road", description: "前往旧国道盐段", type: "reach", targetId: loc.highway, required: 1 }],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questCaravan }], failureConditions: [], rewards: { experience: 110, currencies: { [stamp]: 35 } }, relatedCharacters: [npcDriver], relatedLocations: [loc.highway, loc.market],
      },
    ],
    endings: [],
    npcs: [
      { id: npcRadio, name: "无线电员·麦穗", description: "守着一台改装收音机的年轻人，能按时间和频率记录每一次灯号。", locationId: loc.market, factionId: factionTown, level: 2, personality: "好奇心重，讲话快；遇到无法解释的信号会先记下来，不轻易说它是鬼。" },
      { id: npcKeeper, name: "管井工·迟叔", description: "负责地下蓄水池轮值，知道每根旧管道通向哪里。", locationId: loc.cistern, factionId: factionTown, level: 3, personality: "惜字如金，讲信用；不喜欢别人把短缺说成数字游戏。" },
      { id: npcDriver, name: "车队领航·苇", description: "商队联合会的领航员，熟悉旧国道路标，正等人陪她检查一辆熄火卡车。", locationId: loc.town, factionId: factionCaravan, level: 3, personality: "实用、守时，谈报酬会先讲风险；尊重肯一起干活的人。" },
    ],
    intro: { openingTitle: "盐线镇 · 配给日", openingNarration: "盐线镇今天要重新分配水份额。地下泵房的管井工坚持账本没错，两户人家都拿着旧配给牌等解释；路边集市那头，无线电员麦穗刚收到山口避难站的灯号。商队领航员苇则在修车棚边找同行者。你可以帮忙、接一趟差事、先换些补给，或者朝公路走走。镇上不会替你选一件必须完成的事。", tutorialSteps: [] },
    weeklyQuestPool: [
      { id: "sr-weekly-filter", title: "补充净水滤芯", description: "蓄水池的值班员需要几枚新的滤芯。", objectives: [{ objectiveId: "sr-weekly-cistern", description: "前往地下蓄水池", type: "reach", targetId: loc.cistern, required: 1 }], rewards: { experience: 25, currencies: { [stamp]: 12 } }, relatedLocations: [loc.cistern] },
      { id: "sr-weekly-pump", title: "检查风泵", description: "农场的风泵要在下一场沙暴前检查一遍。", objectives: [{ objectiveId: "sr-weekly-farm", description: "前往风泵农场", type: "reach", targetId: loc.farm, required: 1 }], rewards: { experience: 35, currencies: { [stamp]: 18 } }, relatedLocations: [loc.farm] },
      { id: "sr-weekly-courier", title: "送一封路信", description: "集市里有人要给山口避难站送一封纸信。", objectives: [{ objectiveId: "sr-weekly-shelter", description: "抵达山口避难站", type: "reach", targetId: loc.shelter, required: 1 }], rewards: { experience: 45, currencies: { [stamp]: 24 } }, relatedLocations: [loc.market, loc.shelter] },
    ],
    narrativeConfig: { ...createDefaultNarrativeConfig(), explorationFreedom: 0.9, npcProactivity: 0.75, freshness: 0.75, conflictIntensity: "medium" },
    memoryConfig: createDefaultMemoryConfig(),
    createdAt: now,
    updatedAt: now,
    schemaVersion: WORLD_SCHEMA_VERSION,
  };
}

export const saltRoadTemplate: WorldTemplate = {
  id: "builtin.salt-road",
  name: "灰烬公路·盐线镇",
  style: "post_apocalyptic",
  summary: "废土生存沙盒：经营据点、跑商护送、修理风泵或探索旧国道；水、路况和人情推动长期故事。",
  build: buildSaltRoadWorld,
};
