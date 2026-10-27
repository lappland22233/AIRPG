/**
 * 内置世界模板：灰鸦港的迷雾（奇幻 · 港口悬疑）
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

export function buildGrayHarborWorld(): WorldDefinition {
  const now = Date.now();
  const gold = uuid();
  const loc = {
    harbor: uuid(),
    dock: uuid(),
    lighthouse: uuid(),
    forest: uuid(),
    cove: uuid(),
    guild: uuid(),
  };
  const factionGuild = uuid();
  const factionTide = uuid();
  const clsSwordsman = uuid();
  const clsScholar = uuid();
  const raceHuman = uuid();
  const raceSiren = uuid();
  const skillStrike = uuid();
  const skillInsight = uuid();
  const skillHeal = uuid();
  const itemSword = uuid();
  const itemPotion = uuid();
  const itemPass = uuid();
  const itemMap = uuid();
  const itemCharm = uuid();
  const questMain = uuid();
  const questSide = uuid();
  const npcClergy = uuid();
  const npcFisher = uuid();
  const npcClerk = uuid();

  return {
    id: uuid(),
    name: "灰鸦港的迷雾",
    description:
      "北方海岸的港口小镇灰鸦港已连续三个月被海雾笼罩。渔船接连失踪，潮汐教团在旧灯塔下举行仪式，商会则试图维持贸易与粮食供应。镇民仍要工作、治病、谈判和生活；调查失踪者只是一个入口，玩家也可以做水手、学者、商人、向导，或自行决定何时离开港口。",
    era: "迷雾历 412 年",
    geography: "北方悬崖海岸，港口背靠雾霭森林，退潮时露出沉船湾",
    socialStructure: "商会共治，潮汐教团掌握海事信仰，外来者受到猜忌",
    style: "fantasy",
    lore: {
      history: [
        "三百年前，初代灯塔以沉船湾的残骸建成，镇压了'雾母'。",
        "四十年前最后一次大雾，七名渔民归来后忘记了自己的名字。",
        "今年春天起，海雾再度笼罩港口，再未散去。",
      ],
      naturalLaws: ["魔法随潮汐涨落而增强或衰弱", "真名具有约束力"],
      techLevel: "中世纪早期",
      supernaturalRules: ["雾中不可点名，否则'它'会循声而来", "灯塔火光可驱散雾中形体"],
    },
    story: {
      premise: "灰鸦港是一座被雾困住、却没有停止生活的港镇。商会要维持补给和航线，潮汐教团面对信仰分裂，渔民在失踪和生计之间挣扎；雾母与旧灯塔的传说只是一场更大局势的入口。",
      centralConflict: "灰鸦港能否继续生存，取决于居民怎样处理贸易、信仰、失踪者与雾中的力量。商会希望控制风险和信息，潮汐教团内部对雾有不同解释，镇民则首先关心明天能否出海、买到药、找回亲人。",
      canon: [
        "海雾已持续三个月，海上航行危险但并非绝对不可能；每次出海都需要准备并承担风险。",
        "真名与潮汐有关的法则确实存在，但具体边界尚不完全清楚；角色不能凭传闻掌握全部真相。",
        "灯塔火光可以驱散附近的雾中形体，却无法自动解决贸易、信仰和失踪造成的所有问题。",
        "潮汐教团和商会内部都有不同利益，玩家的出身、盟友与调查目标均未预设。",
      ],
      milestones: [
        { id: "gh-empty-berths", title: "空荡的泊位", situation: "老盐仍守着女儿失踪前的泊位；现场线索、其他渔民的证词和他的选择都可能改变调查方向。", questId: questMain },
        { id: "gh-short-supplies", title: "渐紧的补给", situation: "航线受阻让药品、木料和食物越来越贵，商会会寻找护送者，居民也会为有限的补给争论。" },
        { id: "gh-tide-divisions", title: "教团的分歧", situation: "教团成员对灯塔、献名和雾母的理解并不一致；玩家可能谈判、帮忙、质疑，也可能选择绕开他们。" },
        { id: "gh-low-tide", title: "退潮露出的旧物", situation: "退潮时沉船湾开放，残骸既能提供海图、物资和历史证据，也可能引来雾中危险。时间与准备会影响探索条件。" },
        { id: "gh-after-the-mist", title: "雾后的港口", situation: "即使失踪案有了答案，港口仍要面对幸存者、航线、教团与商会的后续选择；不要把真相揭晓当作强制结局。" },
      ],
      divergencePolicy: "失踪者与灯塔是可选的故事入口，不是教程顺序或玩家必须承担的使命。允许玩家调查、谋生、加入一方、与双方周旋、探索森林和沉船湾，或尝试出港；让雾、潮汐、补给与人物关系根据玩家行动产生可信后果。玩家拒绝主线时继续响应其自选目标；主线真相揭开后继续演绎港镇重建或新的日常，不强行结束冒险。",
    },
    ruleset: {
      ...createDefaultRuleset(),
      // The mystery can resolve without ending the sandbox world. Keep the
      // post-story harbor playable; endings remain available to authored worlds.
      endingConditions: [],
    },
    attributeDefinitions: DEFAULT_ATTRIBUTES.map((a) => ({ ...a })),
    initialSkills: [{ skillId: skillStrike, level: 1 }, { skillId: skillHeal, level: 1 }],
    skills: [
      {
        id: skillStrike,
        target: "enemy",
        cooldownTurns: 1,
        name: "重击",
        description: "倾注力量的单手武器攻击。",
        type: "active",
        maxLevel: 10,
        cost: { resource: "stamina", amount: 3 },
        damageMultiplier: "1.5",
      },
      {
        id: skillInsight,
        name: "洞察",
        description: "观察目标的状态、弱点与谎言。",
        type: "active",
        maxLevel: 5,
        cost: { resource: "mp", amount: 2 },
      },
      {
        id: skillHeal,
        target: "ally",
        cooldownTurns: 2,
        name: "治疗术",
        description: "以生命能量愈合伤口。",
        type: "active",
        maxLevel: 10,
        cost: { resource: "mp", amount: 5 },
        effects: [{ kind: "heal", amount: "10 + 2 * level" }],
      },
    ],
    classes: [
      { id: clsSwordsman, name: "剑士", description: "在码头纠纷中长大的战士，擅长正面交锋。", primaryAttributes: ["strength", "constitution"], growthCurve: { strength: 1.2, constitution: 1.1 } },
      { id: clsScholar, name: "学者", description: "研究古文献与雾母传说的求知者。", primaryAttributes: ["intelligence", "perception"], growthCurve: { intelligence: 1.2, perception: 1.1 } },
    ],
    races: [
      { id: raceHuman, name: "人类", description: "海岸最常见的居民。", attributeModifiers: {}, traits: [] },
      { id: raceSiren, name: "海妖裔", description: "血脉中回荡着潮汐的歌，能在雾中辨明方向。", attributeModifiers: { perception: 2 }, traits: ["雾中感知"] },
    ],
    locations: [
      { id: loc.harbor, name: "灰鸦港", description: "雾气终年不散的主街，旅店与民居沿坡而建。", type: "town", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.dock, name: "港口码头", description: "空荡的泊位，缆绳在雾中无声摆动。", type: "wilderness", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.lighthouse, name: "旧灯塔", description: "灯火已熄灭多年的石塔，潮汐教团在塔下集会。", type: "special", dangerLevel: 4, discoveredByDefault: false, enterConditions: [] },
      { id: loc.forest, name: "雾霭森林", description: "离海越近雾越浓，伐木人近年已不再深入。", type: "wilderness", dangerLevel: 3, discoveredByDefault: true },
      { id: loc.cove, name: "沉船湾", description: "退潮时露出的古船残骸，据说镇压着某种东西。", type: "dungeon", dangerLevel: 6, discoveredByDefault: false },
      { id: loc.guild, name: "商会大厅", description: "账本、契约与压低声音的谈判。", type: "interior", dangerLevel: 1, discoveredByDefault: true },
    ],
    connections: [
      { id: uuid(), fromId: loc.harbor, toId: loc.dock, travelMinutes: 10, bidirectional: true },
      { id: uuid(), fromId: loc.harbor, toId: loc.guild, travelMinutes: 5, bidirectional: true },
      { id: uuid(), fromId: loc.harbor, toId: loc.forest, travelMinutes: 25, bidirectional: true },
      { id: uuid(), fromId: loc.dock, toId: loc.lighthouse, travelMinutes: 30, bidirectional: true },
      { id: uuid(), fromId: loc.forest, toId: loc.cove, travelMinutes: 40, bidirectional: true, conditions: [{ kind: "custom", conditionId: "low_tide", params: {} }] },
    ],
    factions: [
      { id: factionGuild, name: "灰鸦港商会", description: "掌控贸易与秩序的行会联盟。", defaultRelation: 0, relationsToOtherFactions: { [factionTide]: -20 } },
      { id: factionTide, name: "潮汐教团", description: "信奉雾母的海滨教团，近年行动越发隐秘。", defaultRelation: -10, relationsToOtherFactions: { [factionGuild]: -20 } },
    ],
    items: [
      { id: itemSword, name: "生锈的短剑", category: "武器", description: "前任主人的遗物，剑刃上布满海盐痕迹。", rarity: "common", weight: 2, maxStack: 1, buyPrice: 15, sellPrice: 5, currencyId: gold, equipSlot: "main_hand", durabilityMax: 40, unique: false, tradeable: true, droppable: true, consumable: false },
      { id: itemPotion, name: "治疗药水", category: "消耗品", description: "苦涩的草汁，能止住一般的伤口。", rarity: "common", weight: 0.5, maxStack: 10, buyPrice: 25, sellPrice: 8, currencyId: gold, useEffects: [{ kind: "heal", amount: 20 }], unique: false, tradeable: true, droppable: true, consumable: true },
      { id: itemPass, name: "港口通行证", category: "凭证", description: "商会颁发的通行凭证，码头卫兵只认这个。", rarity: "uncommon", weight: 0, maxStack: 1, currencyId: gold, unique: true, tradeable: true, droppable: false, consumable: false },
      { id: itemMap, name: "旧海图", description: "标注着沉船湾位置的手绘海图，边缘被水渍泡得发皱。", category: "任务物品", rarity: "uncommon", weight: 0.2, maxStack: 1, currencyId: gold, unique: true, tradeable: false, droppable: false, consumable: false },
      { id: itemCharm, name: "铜护符", category: "饰品", description: "刻有退潮纹路的护符，戴上后耳边潮声渐稳。", rarity: "rare", weight: 0.3, maxStack: 1, buyPrice: 120, sellPrice: 40, currencyId: gold, equipSlot: "trinket", useEffects: [{ kind: "attributeBonus", attribute: "perception", amount: 1, temporary: false }], unique: false, tradeable: true, droppable: true, consumable: false },
    ],
    currencies: [{ id: gold, name: "金币", symbol: "G", exchangeRateToBase: 1 }],
    quests: [
      {
        id: questMain,
        title: "雾中的失踪者",
        description: "渔民的女儿在码头失踪，最后的目击者只说'雾把她叫走了'。找出真相。",
        type: "main",
        repeatable: false,
        prerequisites: [],
        stages: [
          { stageIndex: 0, title: "调查码头", description: "在港口码头寻找失踪者的踪迹。", objectives: [{ objectiveId: "search-dock", description: "搜查码头", type: "reach", targetId: loc.dock, required: 1 }] },
          { stageIndex: 1, title: "潮汐教团", description: "教团知道些什么，但不会轻易开口。", objectives: [{ objectiveId: "meet-clergy", description: "与教团成员交谈", type: "talk", required: 1 }] },
          { stageIndex: 2, title: "灯塔之下", description: "在旧灯塔找到被雾带走的人。", objectives: [{ objectiveId: "reach-lighthouse", description: "进入旧灯塔", type: "reach", targetId: loc.lighthouse, required: 1 }] },
        ],
        objectives: [{ objectiveId: "find-missing", description: "找到失踪的渔民之女", type: "custom", required: 1 }],
        successConditions: [{ kind: "custom", conditionId: "missing_person_found", params: {} }],
        failureConditions: [{ kind: "custom", conditionId: "missing_person_lost", params: {} }],
        timeoutTurns: 400,
        rewards: { experience: 300, currencies: { [gold]: 150 }, items: [{ itemId: itemCharm, quantity: 1 }], unlocks: [] },
        relatedCharacters: [],
        relatedLocations: [loc.dock, loc.lighthouse, loc.harbor],
        endingInfluences: ["ending-dawn", "ending-fog"],
      },
      {
        id: questSide,
        title: "商会的委托",
        description: "商会愿意为一份完好的潮汐教团仪式记录支付报酬。",
        type: "side",
        repeatable: true,
        prerequisites: [],
        stages: [{ stageIndex: 0, title: "接受委托", description: "从商会大厅接取委托。", objectives: [] }],
        objectives: [{ objectiveId: "deliver-record", description: "向商会交付仪式记录", type: "collect", targetId: itemMap, required: 1 }],
        successConditions: [{ kind: "custom", conditionId: "ritual_record_delivered", params: {} }],
        failureConditions: [],
        rewards: { experience: 80, currencies: { [gold]: 60 } },
        relatedCharacters: [],
        relatedLocations: [loc.guild],
      },
    ],
    endings: [
      { id: "ending-dawn", name: "雾散天明", description: "灯塔重新点燃，海雾退去，港口重获黎明。", isGoodEnding: true },
      { id: "ending-fog", name: "与雾同行", description: "你成为雾的一部分，港口的故事由你低声续写。", isGoodEnding: false },
      { id: "ending-sail", name: "离开灰鸦港", description: "你登上了离港的船，把真相留在身后。", isGoodEnding: false },
    ],
    npcs: [
      { id: npcClergy, name: "雾祷者·伊兰", description: "潮汐教团的宣礼者，长袍下摆浸着海水，说话时从不直视他人。", locationId: loc.lighthouse, factionId: factionTide, level: 3 },
      { id: npcFisher, name: "老盐", description: "在码头晒了四十年网的渔夫，女儿在雾中失踪后，他每晚都守在泊位边。", locationId: loc.dock, level: 2 },
      { id: npcClerk, name: "账房先生·霍恩", description: "商会的账房，袖口干净得可疑，账本里夹着几张写着雾中名字的纸。", locationId: loc.guild, factionId: factionGuild, level: 2 },
    ],
    intro: {
      openingTitle: "灰鸦港 · 雾起时",
      openingNarration:
        "海雾在你踏上栈桥的那一刻合拢，把身后的船影吞得只剩一盏暗灯。灰鸦港已被这场雾困了三个月：老盐守着女儿失踪前的空泊位，商会账房霍恩正为一批迟迟未到的药品发愁，旧灯塔附近则有人在夜里看见火光。你可以先找老盐问问海上的事，去商会接一份护送差事，打听教团的说法，也可以先安顿下来。雾带来了危险，也改变了这里的生意和关系；你要查什么、帮谁、是否留下，都由你决定。",
      tutorialSteps: [
        {
          id: "gh-accept-quest",
          title: "接下第一份委托",
          text: "看画面下方的行动面板，用一句话说出或点选你想做的事，先接下任意一份任务——商会有委托，码头上也有人等着帮忙。",
          highlight: "action-panel",
          completeWhen: { kind: "questAccepted" },
          nextHint: "任务到手了，先去港口码头看看。",
        },
        {
          id: "gh-visit-dock",
          title: "前往港口码头",
          text: "在建议行动里点「前往港口码头」，或在行动面板输入移动指令。空荡的泊位就在灰鸦港主街的石阶下面。",
          highlight: "suggested-actions",
          completeWhen: { kind: "event", eventType: "PLAYER_MOVED", targetId: loc.dock },
          nextHint: "码头边有人守着空泊位——去和他说说话。",
        },
        {
          id: "gh-talk-salt",
          title: "与老盐交谈",
          text: "老盐在泊位边晒了四十年网，女儿在雾中失踪后就没再离开过。在行动面板发起对话，向他打听雾里的事。",
          highlight: "action-panel",
          completeWhen: { kind: "event", eventType: "CHARACTER_TALKED", targetId: npcFisher },
          nextHint: "他说的每一句话都会记进任务日志，别忘了翻看。",
        },
        {
          id: "gh-open-quest-log",
          title: "查看任务日志",
          text: "点击左栏的「任务」入口，打开任务日志确认目标与进度。之后随时可以从这里找回你未完的事。",
          highlight: "quest-link",
          completeWhen: { kind: "manual" },
          nextHint: "雾还没散，灰鸦港的故事才刚刚开始。",
        },
      ],
    },
    weeklyQuestPool: [
      {
        id: "gh-weekly-lantern-watch",
        title: "守灯人的差事",
        description: "灯塔的火熄了多年，商会终于肯出钱雇人上去守一夜。码头上的人都说海雾里的东西怕火光——带上火种，别在塔顶念出任何人的名字。",
        objectives: [
          { objectiveId: "watch-lighthouse", description: "前往旧灯塔点起守夜火", type: "reach", targetId: loc.lighthouse, required: 1 },
        ],
        rewards: { experience: 50, currencies: { [gold]: 30 } },
        relatedCharacters: [npcClerk],
        relatedLocations: [loc.lighthouse, loc.dock],
        endingInfluences: ["ending-dawn"],
      },
      {
        id: "gh-weekly-ledger-names",
        title: "账本里的名字",
        description: "商会账房霍恩的账本里夹着几张写满名字的纸，他从不肯解释那些名字属于谁。替商会跑腿的人有权多问一句——只要你不怕雾记住你的名字。",
        objectives: [
          { objectiveId: "talk-clerk-names", description: "与账房先生·霍恩交谈", type: "talk", targetId: npcClerk, required: 1 },
        ],
        rewards: { experience: 45, currencies: { [gold]: 35 } },
        relatedCharacters: [npcClerk],
        relatedLocations: [loc.guild],
        endingInfluences: ["ending-fog"],
      },
      {
        id: "gh-weekly-fog-remedy",
        title: "出港前的药",
        description: "终于有船长愿意冒雾出港，但海上不只有浪，还有雾里的东西。为船员备足伤药——每一瓶苦涩的草汁，都是从灰鸦港带走的一点人命。",
        objectives: [
          { objectiveId: "collect-potions", description: "收集治疗药水", type: "collect", targetId: itemPotion, required: 3 },
        ],
        rewards: { experience: 40, currencies: { [gold]: 45 } },
        relatedLocations: [loc.harbor, loc.dock],
        endingInfluences: ["ending-sail"],
      },
    ],
    narrativeConfig: {
      ...createDefaultNarrativeConfig(),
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

export const grayHarborTemplate: WorldTemplate = {
  id: "builtin.gray-harbor",
  name: "灰鸦港的迷雾",
  style: "fantasy",
  summary: "奇幻开放世界：在迷雾、潮汐、贸易与信仰交错的港镇生活、调查或远行；失踪案与灯塔只是可选的长期故事入口。",
  build: buildGrayHarborWorld,
};
