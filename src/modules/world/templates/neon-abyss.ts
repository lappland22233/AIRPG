/**
 * 内置世界模板：霓虹深渊（科幻 · 赛博朋克）
 */

import { uuid } from "@/db/uuid";
import {
  DEFAULT_ATTRIBUTES,
  createDefaultMemoryConfig,
  createDefaultNarrativeConfig,
  createDefaultRuleset,
  WORLD_SCHEMA_VERSION,
} from "../world-schema";
import type { WorldDefinition, WorldTemplate } from "@/types";

export function buildNeonAbyssWorld(): WorldDefinition {
  const now = Date.now();
  const credits = uuid();
  const loc = {
    ground: uuid(),
    market: uuid(),
    tower: uuid(),
    pipes: uuid(),
    clinic: uuid(),
  };
  const factionCorp = uuid();
  const factionFree = uuid();
  const clsHacker = uuid();
  const clsMerc = uuid();
  const raceHuman = uuid();
  const raceCyborg = uuid();
  const skillHack = uuid();
  const skillShot = uuid();
  const skillPatch = uuid();
  const itemBaton = uuid();
  const itemInjector = uuid();
  const itemChip = uuid();
  const itemMask = uuid();
  const questMain = uuid();
  const questSide = uuid();
  const npcVendor = uuid();
  const npcFixer = uuid();

  return {
    id: uuid(),
    name: "霓虹深渊",
    description:
      "第 7 区的霓虹永远亮着，因为没人记得关。寰宇企业控制地面设施，自由联线经营地下网络，普通居民则在租金、义体债务和日常工作之间求生。一段从封锁管道传出的信号正在扰乱城市系统，但它不是等着玩家完成的唯一任务：这里也有谋生、探索、交易、交涉、改造义体和选择立场的空间。",
    era: "联合历 2187 年",
    geography: "巨型立体都市第 7 区：地面上层市场与企业塔，下层为维护管道与黑市",
    socialStructure: "企业公民制与地下自由民的二元对立，信用点即权力",
    style: "sci_fi",
    lore: {
      history: [
        "大断电之后，企业以'光带计划'重建了城市，也重建了控制。",
        "十年前，下层管道在一次事故后被整体封锁，官方称无人生还。",
        "三周前，一段无法溯源的信号开始在所有频段低语。",
      ],
      naturalLaws: ["义体需要冷却，过度改造会侵蚀'人格完整性'", "信号可被劫持，也可被聆听"],
      techLevel: "近未来：义体、脑机接口、无人机物流",
      supernaturalRules: ["无魔法；'深渊信号'表现出近似智能的行为，来源不明"],
    },
    story: {
      premise: "第 7 区是一座会继续运转的垂直城市：居民要交租、修义体、找工作，企业与自由联线争夺基础设施，而旧管道中的异常广播只是其中一条长期展开的线索。玩家的身份、目标和立场没有预设。",
      centralConflict: "当城市的照明、医疗和身份系统都由少数势力控制时，谁有权决定信息公开到什么程度、谁来承担失控信号的代价？寰宇企业、自由联线、市场居民和信号本身都可能给出不同答案。",
      canon: [
        "第 7 区的地面服务由寰宇企业运营，地下市场与自治网络有自己的规矩；两方都不是铁板一块。",
        "下层管道已封锁十年，三周前开始出现的信号会影响设备，但目前没有任何人能证明它的来源或意图。",
        "义体改造需要维护，故障、债务和身份记录会带来现实代价；不存在突然出现的魔法或无代价升级。",
        "玩家是否调查信号、加入势力、接取委托或只经营自己的生活，都由玩家决定。",
      ],
      milestones: [
        { id: "na-broadcast", title: "广播扩散", situation: "市场终端偶尔收到同一段短讯，企业称是设备故障，自由联线则在收集录音；两种说法都需要证据。", questId: questMain },
        { id: "na-district-pressure", title: "街区的生计", situation: "租金、诊所欠款和执法无人机持续影响居民。谁提供工作、保护或补给，会改变街区对各方的信任。" },
        { id: "na-fragile-deals", title: "脆弱的交易", situation: "企业安保、自由联线和市场商户都需要情报，也都可能提出有条件的合作；承诺、背叛与利益应由实际行动造成。" },
        { id: "na-belowground", title: "封锁线以下", situation: "管道入口、供电节点和废弃维护站提供调查、拾荒与高风险委托的机会。信号的真相只在玩家采取行动并找到证据后逐渐显露。" },
        { id: "na-after-broadcast", title: "信号之后", situation: "无论信号最终被利用、公开、隔离还是被忽略，第 7 区仍有长期运行的市场、居民关系、势力冲突与新工作。" },
      ],
      divergencePolicy: "市场纠纷与深渊信号是可选入口，不是强制的新手路线。玩家可以做黑客、佣兵、商人、调查者、势力中间人，或暂时不接任务；根据玩家已做的事推进街区和势力的因果反应，不用新任务、强制事件或巧合把玩家拉回主线。信号谜底揭开后继续演绎后果与城市日常，不把世界当成通关即结束的关卡。",
    },
    ruleset: {
      ...createDefaultRuleset(),
      // Tracing the signal opens a new phase rather than closing the district.
      endingConditions: [],
    },
    attributeDefinitions: DEFAULT_ATTRIBUTES.map((a) => ({ ...a })),
    initialSkills: [{ skillId: skillShot, level: 1 }, { skillId: skillPatch, level: 1 }],
    skills: [
      {
        id: skillHack,
        name: "系统入侵",
        description: "透过终端与义体接口撕开防线。",
        type: "active",
        maxLevel: 10,
        cost: { resource: "mp", amount: 4 },
        effects: [{ kind: "custom", effectId: "disable_device", params: {} }],
      },
      {
        id: skillShot,
        target: "enemy",
        cooldownTurns: 1,
        name: "精准射击",
        description: "一发入魂的远程攻击。",
        type: "active",
        maxLevel: 10,
        cost: { resource: "stamina", amount: 2 },
        damageMultiplier: "1.6",
      },
      {
        id: skillPatch,
        target: "ally",
        cooldownTurns: 2,
        name: "紧急修复",
        description: "战场纳米修复，稳定伤势。",
        type: "active",
        maxLevel: 5,
        cost: { resource: "mp", amount: 6 },
        effects: [{ kind: "heal", amount: "12 + 2 * level" }],
      },
    ],
    classes: [
      { id: clsHacker, name: "黑客", description: "在数据缝隙里谋生的潜入者。", primaryAttributes: ["intelligence", "perception"], growthCurve: { intelligence: 1.2, perception: 1.1 } },
      { id: clsMerc, name: "佣兵", description: "信用点换子弹的亡命徒。", primaryAttributes: ["strength", "agility"], growthCurve: { strength: 1.15, agility: 1.15 } },
    ],
    races: [
      { id: raceHuman, name: "纯人类", description: "未做改造的原生躯体。", attributeModifiers: {}, traits: [] },
      { id: raceCyborg, name: "赛博改造人", description: "以机械换取力量，代价是渐远的自我。", attributeModifiers: { strength: 2, charisma: -1 }, traits: ["冷却系统"] },
    ],
    locations: [
      { id: loc.ground, name: "第 7 区地面", description: "永昼的霓虹街区，无人机在楼宇间穿梭。", type: "town", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.market, name: "霓虹市场", description: "合法与非法商品在同一片雨棚下交易。", type: "interior", dangerLevel: 3, discoveredByDefault: true },
      { id: loc.tower, name: "企业塔", description: "寰宇企业第 7 区总部，保安无人机昼夜巡逻。", type: "interior", dangerLevel: 5, discoveredByDefault: true },
      { id: loc.pipes, name: "下层管道", description: "封锁十年的维护层，信号从这里传出。", type: "dungeon", dangerLevel: 7, discoveredByDefault: false },
      { id: loc.clinic, name: "黑诊所", description: "无证义体医生，只收现金不问来历。", type: "interior", dangerLevel: 1, discoveredByDefault: true },
    ],
    connections: [
      { id: uuid(), fromId: loc.ground, toId: loc.market, travelMinutes: 8, bidirectional: true },
      { id: uuid(), fromId: loc.ground, toId: loc.tower, travelMinutes: 15, bidirectional: true, conditions: [{ kind: "custom", conditionId: "has_access", params: {} }] },
      { id: uuid(), fromId: loc.ground, toId: loc.clinic, travelMinutes: 12, bidirectional: true },
      { id: uuid(), fromId: loc.market, toId: loc.pipes, travelMinutes: 20, bidirectional: true },
    ],
    factions: [
      { id: factionCorp, name: "寰宇企业", description: "城市的实际统治者，秩序即利润。", defaultRelation: 0, relationsToOtherFactions: { [factionFree]: -50 } },
      { id: factionFree, name: "自由联线", description: "地下自治网络，信奉信息自由。", defaultRelation: 10, relationsToOtherFactions: { [factionCorp]: -50 } },
    ],
    items: [
      { id: itemBaton, name: "电击棍", category: "武器", description: "标准款防身器械，接触面有焦痕。", rarity: "common", weight: 1, maxStack: 1, buyPrice: 200, sellPrice: 60, currencyId: credits, equipSlot: "main_hand", durabilityMax: 50, unique: false, tradeable: true, droppable: true, consumable: false },
      { id: itemInjector, name: "纳米注射器", category: "消耗品", description: "一次性愈合泡沫，刺痛但有效。", rarity: "common", weight: 0.2, maxStack: 5, buyPrice: 150, sellPrice: 40, currencyId: credits, useEffects: [{ kind: "heal", amount: 25 }], unique: false, tradeable: true, droppable: true, consumable: true },
      { id: itemChip, name: "加密数据芯片", category: "任务物品", description: "来自下层管道的信号样本，外壳烫得反常。", rarity: "rare", weight: 0.1, maxStack: 1, currencyId: credits, unique: true, tradeable: false, droppable: false, consumable: false },
      { id: itemMask, name: "伪装面具", category: "饰品", description: "匹配目标面部数据的临时身份。", rarity: "uncommon", weight: 0.5, maxStack: 1, buyPrice: 600, sellPrice: 200, currencyId: credits, equipSlot: "trinket", unique: false, tradeable: true, droppable: true, consumable: false },
    ],
    currencies: [{ id: credits, name: "信用点", symbol: "₡", exchangeRateToBase: 1 }],
    quests: [
      {
        id: questMain,
        title: "深渊信号",
        description: "一段无法溯源的信号从封锁十年的下层管道持续广播。找出它的来源。",
        type: "main",
        repeatable: false,
        prerequisites: [],
        stages: [
          { stageIndex: 0, title: "捕获信号", description: "取得一段信号样本。", objectives: [{ objectiveId: "get-chip", description: "获得加密数据芯片", type: "collect", targetId: itemChip, required: 1 }] },
          { stageIndex: 1, title: "深入管道", description: "进入下层管道追踪信号源头。", objectives: [{ objectiveId: "enter-pipes", description: "进入下层管道", type: "reach", targetId: loc.pipes, required: 1 }] },
        ],
        objectives: [{ objectiveId: "trace-signal", description: "追溯信号的来源", type: "custom", required: 1 }],
        successConditions: [{ kind: "custom", conditionId: "signal_traced", params: {} }],
        failureConditions: [{ kind: "custom", conditionId: "signal_lost", params: {} }],
        timeoutTurns: 500,
        rewards: { experience: 400, currencies: { [credits]: 2000 }, unlocks: [] },
        relatedCharacters: [],
        relatedLocations: [loc.pipes, loc.market, loc.tower],
        endingInfluences: ["ending-signal", "ending-silence"],
      },
      {
        id: questSide,
        title: "市场纠纷",
        description: "霓虹市场的摊主被无人机执法骚扰，自由联线愿意付钱解决问题。",
        type: "side",
        repeatable: true,
        prerequisites: [],
        stages: [{ stageIndex: 0, title: "接受委托", description: "从市场接取委托。", objectives: [] }],
        objectives: [{ objectiveId: "stop-drone", description: "阻止执法无人机的骚扰", type: "custom", required: 1 }],
        successConditions: [{ kind: "custom", conditionId: "drone_stopped", params: {} }],
        failureConditions: [],
        rewards: { experience: 100, currencies: { [credits]: 300 } },
        relatedCharacters: [],
        relatedLocations: [loc.market],
      },
    ],
    endings: [
      { id: "ending-signal", name: "聆听者", description: "你听懂了信号，也让它听见了你。", isGoodEnding: true },
      { id: "ending-silence", name: "静默", description: "信号被掐断，城市继续假装一切正常。", isGoodEnding: false },
      { id: "ending-ascend", name: "升格", description: "你把自己上传进了信号的频率。", isGoodEnding: false },
    ],
    npcs: [
      { id: npcVendor, name: "摊主·阿岚", description: "霓虹市场的义体零件摊主，最近被执法无人机盯上，眼里的红血丝比霓虹还亮。", locationId: loc.market, level: 2 },
      { id: npcFixer, name: "联络人·零", description: "自由联线在第 7 区的接头人，面部投影每三秒换一次，从不说真名。", locationId: loc.ground, factionId: factionFree, level: 3 },
    ],
    intro: {
      openingTitle: "霓虹深渊 · 永夜上行",
      openingNarration:
        "第 7 区的霓虹永远亮着，因为没人记得关。三周前，一段无法溯源的信号钻进所有频段；有人说自己的义体因此失灵，也有人靠倒卖录音赚了第一笔钱。市场摊主阿岚正被执法无人机盯上，联络人零在找肯跑腿的人，黑诊所则贴出一张缺人护送的药品清单。你也可以先找住处、修理设备，或者沿着那段广播自己查起。悬赏栏上的活儿只是城市给出的机会，接不接由你决定。",
      tutorialSteps: [
        {
          id: "na-accept-quest",
          title: "接下第一份委托",
          text: "看画面下方的行动面板，用一句话接下一份委托——市场纠纷来钱快，深渊信号来钱更多。在第 7 区，没有委托就没有信用点。",
          highlight: "action-panel",
          completeWhen: { kind: "questAccepted" },
          nextHint: "信用点到账之前，先去霓虹市场踩个点。",
        },
        {
          id: "na-visit-market",
          title: "前往霓虹市场",
          text: "在建议行动里点「前往霓虹市场」，或在行动面板输入移动指令。合法与非法商品在同一片雨棚下交易，情报是其中最贵的一种。",
          highlight: "suggested-actions",
          completeWhen: { kind: "event", eventType: "PLAYER_MOVED", targetId: loc.market },
          nextHint: "去找摊主·阿岚——他眼里的红血丝比霓虹还亮。",
        },
        {
          id: "na-talk-vendor",
          title: "与摊主·阿岚交谈",
          text: "在行动面板发起对话，向摊主·阿岚打听执法无人机的骚扰和下层管道的传闻。",
          highlight: "action-panel",
          completeWhen: { kind: "event", eventType: "CHARACTER_TALKED", targetId: npcVendor },
          nextHint: "他说的话可能已经过期——信一半，查另一半。",
        },
      ],
    },
    weeklyQuestPool: [
      {
        id: "na-weekly-pipe-recording",
        title: "管道拾荒",
        description: "封锁十年的下层管道里堆着旧时代的零件，也堆着没人敢听完的信号。捞一段管道录音回来，黑市按秒付钱——前提是你的义体接口还扛得住那阵电流声。",
        objectives: [
          { objectiveId: "reach-pipes", description: "进入下层管道", type: "reach", targetId: loc.pipes, required: 1 },
        ],
        rewards: { experience: 60, currencies: { [credits]: 200 } },
        relatedLocations: [loc.pipes, loc.market],
        endingInfluences: ["ending-signal"],
      },
      {
        id: "na-weekly-vendor-relief",
        title: "摊主的心事",
        description: "执法无人机又把阿岚的摊位照了个遍，他眼里的红血丝比霓虹还亮。他不想惹事，只想有人替他向自由联线递句话，让市场安静几天。",
        objectives: [
          { objectiveId: "talk-vendor", description: "与摊主·阿岚交谈", type: "talk", targetId: npcVendor, required: 1 },
        ],
        rewards: { experience: 50, currencies: { [credits]: 150 } },
        relatedCharacters: [npcVendor],
        relatedLocations: [loc.market],
        endingInfluences: ["ending-silence"],
      },
      {
        id: "na-weekly-clinic-supply",
        title: "黑诊所的补给",
        description: "无证医生只收现金不问来历，但愈合泡沫快见底了。三支纳米注射器，换一晚不用排队的手术——也换一个没人追问你名字的夜晚。",
        objectives: [
          { objectiveId: "collect-injectors", description: "收集纳米注射器", type: "collect", targetId: itemInjector, required: 3 },
        ],
        rewards: { experience: 55, currencies: { [credits]: 180 } },
        relatedLocations: [loc.clinic],
        endingInfluences: ["ending-ascend"],
      },
    ],
    narrativeConfig: {
      ...createDefaultNarrativeConfig(),
      descriptionLength: "medium",
      conflictIntensity: "high",
      explorationFreedom: 0.9,
      npcProactivity: 0.75,
      freshness: 0.75,
    },
    memoryConfig: createDefaultMemoryConfig(),
    createdAt: now,
    updatedAt: now,
    schemaVersion: WORLD_SCHEMA_VERSION,
  };
}

export const neonAbyssTemplate: WorldTemplate = {
  id: "builtin.neon-abyss",
  name: "霓虹深渊",
  style: "sci_fi",
  summary: "科幻 · 赛博朋克开放世界：在企业、自由联线和街区居民的利益之间谋生、探索与选择；深渊信号是一条可追查的长期谜团。",
  build: buildNeonAbyssWorld,
};
