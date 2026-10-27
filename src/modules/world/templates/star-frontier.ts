/** 内置世界模板：群星边境·第九航标（科幻 · 边境探索） */

import { uuid } from "@/db/uuid";
import {
  DEFAULT_ATTRIBUTES,
  createDefaultMemoryConfig,
  createDefaultNarrativeConfig,
  createDefaultRuleset,
  WORLD_SCHEMA_VERSION,
} from "../world-schema";
import type { WorldDefinition, WorldTemplate } from "@/types";

export function buildStarFrontierWorld(): WorldDefinition {
  const now = Date.now();
  const credit = uuid();
  const loc = { station: uuid(), garden: uuid(), market: uuid(), shipyard: uuid(), wreck: uuid(), beacon: uuid() };
  const factionCoop = uuid();
  const factionHelix = uuid();
  const clsPilot = uuid();
  const clsTech = uuid();
  const raceSettler = uuid();
  const raceSpacer = uuid();
  const skillAim = uuid();
  const skillRepair = uuid();
  const itemBlade = uuid();
  const itemPatch = uuid();
  const itemLog = uuid();
  const itemSuit = uuid();
  const questBeacon = uuid();
  const questWater = uuid();
  const questWreck = uuid();
  const npcMechanic = uuid();
  const npcLiaison = uuid();
  const npcPilot = uuid();

  return {
    id: uuid(),
    name: "群星边境·第九航标",
    description: "边境中继站“远灯”离最近的殖民地九天航程。补给船迟到、旧航标失联、各方都在争夺有限的燃料与维修能力。玩家可以当飞行员、技师、商队护卫、测绘员或独立拾荒者；调查航标只是众多长期故事之一。",
    era: "人类外拓历 63 年",
    geography: "远灯空间站、温室环、船坞、漂流船骸带与失联的第九航标",
    socialStructure: "空间站自治合作社依赖贸易生存，赫利克斯航运公司控制大部分远航许可与燃料合同",
    style: "sci_fi",
    lore: {
      history: [
        "远灯站由最初一批维修船员拼装而成，后来成为边境商路的补给点。",
        "五年前第九航标遭遇微陨石群，官方维修记录显示它已恢复工作。",
        "六周前所有船只开始收到来源不明的重复脉冲，最近一次补给船也因此失约。",
      ],
      naturalLaws: ["远航必须计算燃料、辐射和通讯延迟", "空间站的重力来自旋转环，离站后需要适应失重"],
      techLevel: "成熟近未来：聚变推进、轨道空间站、有限带宽的深空通讯",
      supernaturalRules: ["没有已证实的超自然现象；异常信号可能来自故障、人为操作或尚未识别的自然源"],
    },
    story: {
      premise: "远灯站是一个会继续运转的边境聚落。站民得靠维修、交易和互助熬过补给间隔；公司想把航标与燃料合同变成长期垄断，独立船员则争取自己的航路。玩家来这里的目的由玩家决定。",
      centralConflict: "边境生存依赖合作，但稀缺的燃料、航行数据和维修权正在被少数人控制。第九航标的异常脉冲可能改变商路，也可能只是有人借它牟利。",
      canon: [
        "第九航标已经失联，远灯站没有足够资源同时派出所有维修队。",
        "异常脉冲是真实的，但其来源、含义和发送者都尚未确定。",
        "赫利克斯公司与空间站合作社内部都有不同立场，不是单一意志的组织。",
        "离站行动需要现实准备；燃料、维修、空气和通讯延迟都会影响结果。",
      ],
      milestones: [
        { id: "sf-delayed-supply", title: "迟到的补给", situation: "温室的营养液库存下降，船坞却停着两艘能修但缺零件的船；不同居民会提出互相冲突的优先顺序。" },
        { id: "sf-beacon-pulse", title: "航标脉冲", situation: "中继站偶尔接收到重复脉冲。修理、监听、追踪来源或把数据卖给公司，都可能带来不同线索与代价。", questId: questBeacon },
        { id: "sf-wreck-trade", title: "船骸带的生意", situation: "漂流船骸带有可回收的设备，也有失联船员的遗物；拾荒队、公司回收船和遇险者可能同时抵达。" },
        { id: "sf-license-pressure", title: "航行许可", situation: "赫利克斯提出以燃料换取独家航标数据，合作社担心失去议价权；任何协议都应由玩家参与后才会改变局势。" },
        { id: "sf-after-contact", title: "接触之后", situation: "无论脉冲被解释、隐藏、卖出或暂时搁置，远灯仍要经营航线、修复飞船并迎接新的边境居民。" },
      ],
      divergencePolicy: "航标任务是可选线索，不是必须完成的教程。支持玩家从站内工作、护航、拾荒、贸易、外交或自建航路开始；根据燃料、合同、人物承诺和已知证据推进局势，不替玩家选择阵营，也不在主线结束后关闭世界。",
    },
    ruleset: createDefaultRuleset(),
    attributeDefinitions: DEFAULT_ATTRIBUTES.map((a) => ({ ...a })),
    initialSkills: [{ skillId: skillAim, level: 1 }, { skillId: skillRepair, level: 1 }],
    skills: [
      { id: skillAim, name: "稳定射击", description: "利用掩体和呼吸控制完成精准射击。", type: "active", target: "enemy", cooldownTurns: 1, maxLevel: 10, cost: { resource: "stamina", amount: 2 }, damageMultiplier: "1.5" },
      { id: skillRepair, name: "应急检修", description: "快速处理装备故障与外伤。", type: "active", target: "ally", cooldownTurns: 2, maxLevel: 5, cost: { resource: "mp", amount: 4 }, effects: [{ kind: "heal", amount: "10 + 2 * level" }] },
    ],
    classes: [
      { id: clsPilot, name: "远航飞行员", description: "习惯在燃料报警和通讯延迟中判断航线。", primaryAttributes: ["agility", "perception"], growthCurve: { agility: 1.2, perception: 1.1 } },
      { id: clsTech, name: "空间站技师", description: "会用有限零件让老设备继续工作。", primaryAttributes: ["intelligence", "constitution"], growthCurve: { intelligence: 1.2, constitution: 1.1 } },
    ],
    races: [
      { id: raceSettler, name: "殖民地居民", description: "在行星重力与站内生活之间长大。", attributeModifiers: { constitution: 1 }, traits: ["地表适应"] },
      { id: raceSpacer, name: "世代船员", description: "家族长期生活在旋转空间站与货船上。", attributeModifiers: { agility: 1, perception: 1 }, traits: ["失重熟练"] },
    ],
    locations: [
      { id: loc.station, name: "远灯中继站", description: "拥挤的旋转居住环，公共广播每小时播报一次配给。", type: "town", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.garden, name: "藻类温室", description: "提供食物和氧气的狭长农区，营养液管线需要定期维护。", type: "interior", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.market, name: "环形集市", description: "交换零件、航线情报和船员服务的公共甲板。", type: "interior", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.shipyard, name: "维修船坞", description: "两艘货船停在外侧泊位，修理进度取决于零件与合同。", type: "interior", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.wreck, name: "漂流船骸带", description: "散落的船体板和冻结货柜缓慢翻滚，救援信号时断时续。", type: "wilderness", dangerLevel: 5, discoveredByDefault: false },
      { id: loc.beacon, name: "第九航标", description: "远灯站外的无人中继设施，外壳有一道新近的撞击裂缝。", type: "special", dangerLevel: 4, discoveredByDefault: false },
    ],
    connections: [
      { id: uuid(), fromId: loc.station, toId: loc.garden, travelMinutes: 5, bidirectional: true },
      { id: uuid(), fromId: loc.station, toId: loc.market, travelMinutes: 4, bidirectional: true },
      { id: uuid(), fromId: loc.station, toId: loc.shipyard, travelMinutes: 8, bidirectional: true },
      { id: uuid(), fromId: loc.shipyard, toId: loc.wreck, travelMinutes: 90, bidirectional: true },
      { id: uuid(), fromId: loc.wreck, toId: loc.beacon, travelMinutes: 45, bidirectional: true },
    ],
    factions: [
      { id: factionCoop, name: "远灯合作社", description: "由站民和独立船员组成，优先保障空间站持续运行。", defaultRelation: 10, relationsToOtherFactions: { [factionHelix]: -15 } },
      { id: factionHelix, name: "赫利克斯航运", description: "提供大部分燃料与航行许可，希望掌控第九航标。", defaultRelation: 0, relationsToOtherFactions: { [factionCoop]: -15 } },
    ],
    items: [
      { id: itemBlade, name: "维修切割器", category: "工具", description: "可切割薄金属，也能在近身时当作危险武器。", rarity: "common", weight: 2, maxStack: 1, buyPrice: 90, sellPrice: 30, currencyId: credit, equipSlot: "main_hand", durabilityMax: 40, unique: false, tradeable: true, droppable: true, consumable: false },
      { id: itemPatch, name: "医用凝胶包", category: "消耗品", description: "用于封闭小伤口的无菌凝胶。", rarity: "common", weight: 0.3, maxStack: 5, buyPrice: 35, sellPrice: 10, currencyId: credit, useEffects: [{ kind: "heal", amount: 22 }], unique: false, tradeable: true, droppable: true, consumable: true },
      { id: itemLog, name: "航标黑匣记录", category: "任务物品", description: "第九航标的诊断记录，数据段落有明显缺失。", rarity: "rare", weight: 0.1, maxStack: 1, currencyId: credit, unique: true, tradeable: false, droppable: false, consumable: false },
      { id: itemSuit, name: "舱外维修服", category: "装备", description: "有划痕的舱外服，密封圈刚换过。", rarity: "uncommon", weight: 4, maxStack: 1, buyPrice: 250, sellPrice: 80, currencyId: credit, equipSlot: "armor", durabilityMax: 60, unique: false, tradeable: true, droppable: true, consumable: false },
    ],
    currencies: [{ id: credit, name: "站内点数", symbol: "CR", exchangeRateToBase: 1 }],
    quests: [
      {
        id: questBeacon, title: "第九航标的回声", description: "查清航标为什么持续发送重复脉冲；你可以修复、追踪、交易或暂时搁置这条线索。", type: "main", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "寻找可靠信号", description: "从远灯站与航标附近收集足够证据。", objectives: [
          { objectiveId: "sf-talk-mechanic", description: "向站内技师了解航标维修记录", type: "talk", targetId: npcMechanic, required: 1 },
          { objectiveId: "sf-reach-beacon", description: "抵达第九航标", type: "reach", targetId: loc.beacon, required: 1 },
          { objectiveId: "sf-find-log", description: "取得航标黑匣记录", type: "collect", targetId: itemLog, required: 1 },
        ] }],
        objectives: [
          { objectiveId: "sf-talk-mechanic", description: "向站内技师了解航标维修记录", type: "talk", targetId: npcMechanic, required: 1 },
          { objectiveId: "sf-reach-beacon", description: "抵达第九航标", type: "reach", targetId: loc.beacon, required: 1 },
          { objectiveId: "sf-find-log", description: "取得航标黑匣记录", type: "collect", targetId: itemLog, required: 1 },
        ],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questBeacon }], failureConditions: [], rewards: { experience: 300, currencies: { [credit]: 500 } }, relatedCharacters: [npcMechanic], relatedLocations: [loc.station, loc.beacon],
      },
      {
        id: questWater, title: "温室的配给", description: "温室的循环泵效率下降，维修队和配给管理员对谁该优先得到备用电池意见不一。", type: "side", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "恢复循环", description: "了解温室状况并协商一份可执行的维修方案。", objectives: [
          { objectiveId: "sf-garden", description: "检查藻类温室", type: "reach", targetId: loc.garden, required: 1 },
          { objectiveId: "sf-talk-liaison", description: "与赫利克斯联络员谈谈电池调配", type: "talk", targetId: npcLiaison, required: 1 },
        ] }],
        objectives: [
          { objectiveId: "sf-garden", description: "检查藻类温室", type: "reach", targetId: loc.garden, required: 1 },
          { objectiveId: "sf-talk-liaison", description: "与赫利克斯联络员谈谈电池调配", type: "talk", targetId: npcLiaison, required: 1 },
        ],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questWater }], failureConditions: [], rewards: { experience: 100, currencies: { [credit]: 120 } }, relatedCharacters: [npcLiaison], relatedLocations: [loc.garden, loc.station],
      },
      {
        id: questWreck, title: "失联船员", description: "漂流船骸带传来一段断续求救信号。确认船员状况后，决定是否救援、搜寻货物或把坐标交给别人。", type: "side", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "确认求救信号", description: "到船骸带核实信号来源。", objectives: [{ objectiveId: "sf-wreck", description: "前往漂流船骸带", type: "reach", targetId: loc.wreck, required: 1 }] }],
        objectives: [{ objectiveId: "sf-wreck", description: "前往漂流船骸带", type: "reach", targetId: loc.wreck, required: 1 }],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questWreck }], failureConditions: [], rewards: { experience: 120, currencies: { [credit]: 160 } }, relatedCharacters: [npcPilot], relatedLocations: [loc.wreck, loc.shipyard],
      },
    ],
    endings: [],
    npcs: [
      { id: npcMechanic, name: "技师·柯恩", description: "远灯站的维修主管，保留着一份与官方记录不一致的航标检修表。", locationId: loc.station, factionId: factionCoop, level: 3, personality: "说话直接，凡事先问零件从哪里来；不喜欢公司把风险外包给站民。" },
      { id: npcLiaison, name: "联络员·萨芙", description: "赫利克斯的合同谈判代表，带着一箱备用电池和一份条款很多的燃料协议。", locationId: loc.market, factionId: factionHelix, level: 3, personality: "礼貌、耐心，善于把限制说成保障；谈判时会让对方先提出条件。" },
      { id: npcPilot, name: "飞行员·弥娅", description: "独立拖船“缝隙号”的船长，最后一次经过船骸带时听到了求救声。", locationId: loc.shipyard, level: 4, personality: "幽默但警惕，谈风险会报出真实数字，不接受空口承诺。" },
    ],
    intro: { openingTitle: "远灯站 · 补给窗口", openingNarration: "远灯站的广播刚报完配给：温室泵需要检修，船坞要等零件，外侧通讯阵列又收到了第九航标的重复脉冲。技师柯恩在找能上舱外的人，赫利克斯联络员带来一份新合同，拖船船长弥娅则在打听谁愿意去船骸带。你可以接活、谈条件、先找自己的落脚处，或从信号开始查起。这里没有规定你必须替谁解决问题。", tutorialSteps: [] },
    weeklyQuestPool: [
      { id: "sf-weekly-check-valve", title: "检查温室阀门", description: "温室的循环阀每周都要复查。", objectives: [{ objectiveId: "sf-weekly-garden", description: "前往藻类温室", type: "reach", targetId: loc.garden, required: 1 }], rewards: { experience: 35, currencies: { [credit]: 45 } }, relatedLocations: [loc.garden] },
      { id: "sf-weekly-haul", title: "船坞搬运", description: "把一批封装零件送到维修船坞。", objectives: [{ objectiveId: "sf-weekly-yard", description: "前往维修船坞", type: "reach", targetId: loc.shipyard, required: 1 }], rewards: { experience: 40, currencies: { [credit]: 55 } }, relatedLocations: [loc.shipyard] },
      { id: "sf-weekly-listen", title: "监听航标", description: "记录一次航标脉冲的时间与强度。", objectives: [{ objectiveId: "sf-weekly-beacon", description: "抵达第九航标", type: "reach", targetId: loc.beacon, required: 1 }], rewards: { experience: 60, currencies: { [credit]: 80 } }, relatedLocations: [loc.beacon] },
    ],
    narrativeConfig: { ...createDefaultNarrativeConfig(), explorationFreedom: 0.9, npcProactivity: 0.75, freshness: 0.75, pacing: "balanced" },
    memoryConfig: createDefaultMemoryConfig(),
    createdAt: now,
    updatedAt: now,
    schemaVersion: WORLD_SCHEMA_VERSION,
  };
}

export const starFrontierTemplate: WorldTemplate = {
  id: "builtin.star-frontier",
  name: "群星边境·第九航标",
  style: "sci_fi",
  summary: "太空边境沙盒：经营空间站生活、协商燃料合同、维修飞船或探索漂流船骸；航标异常只是可选主线。",
  build: buildStarFrontierWorld,
};
