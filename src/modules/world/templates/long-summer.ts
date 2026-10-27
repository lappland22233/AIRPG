/** 内置世界模板：长夏来信（现代 · 小城怪谈与日常） */

import { uuid } from "@/db/uuid";
import {
  DEFAULT_ATTRIBUTES,
  createDefaultMemoryConfig,
  createDefaultNarrativeConfig,
  createDefaultRuleset,
  WORLD_SCHEMA_VERSION,
} from "../world-schema";
import type { WorldDefinition, WorldTemplate } from "@/types";

export function buildLongSummerWorld(): WorldDefinition {
  const now = Date.now();
  const yuan = uuid();
  const loc = { town: uuid(), archive: uuid(), radio: uuid(), market: uuid(), gate: uuid(), theater: uuid() };
  const factionCounty = uuid();
  const factionRadio = uuid();
  const clsReporter = uuid();
  const clsTechnician = uuid();
  const raceLocal = uuid();
  const raceVisitor = uuid();
  const skillInsight = uuid();
  const skillFirstAid = uuid();
  const itemRecorder = uuid();
  const itemTape = uuid();
  const itemFlashlight = uuid();
  const itemLetter = uuid();
  const questLetter = uuid();
  const questFlood = uuid();
  const questFerry = uuid();
  const npcHost = uuid();
  const npcArchivist = uuid();
  const npcWorker = uuid();

  return {
    id: uuid(),
    name: "长夏来信",
    description: "南方小城长夏县有条河、一座快停播的电台，以及一段每逢闷热夜晚就会提前播出的失踪者名单。镇里的人仍要上班、照看家人、修水闸和还贷款。玩家可以做记者、维修工、外地旅人或普通居民；调查怪谈、维持日常、追人情线或离开小城都是有效的玩法。",
    era: "当代",
    geography: "长夏县城、旧档案馆、夜班电台、河堤水闸、夜市与停业电影院",
    socialStructure: "县城熟人社会，地方事务会掌握档案与基础设施，夜班电台互助社替居民传消息",
    style: "mystery",
    lore: {
      history: [
        "长夏县沿河建城，旧电影院和广播站曾是几代居民共同的公共空间。",
        "十二年前一次洪水后，县里把纸质档案转入旧档案馆，部分录音带一直没有编号。",
        "近一个月，夜班电台偶尔收到标注为次日日期的节目片段，其中出现过两名后来失踪者的名字。",
      ],
      naturalLaws: ["手机、录音、监控与口述记忆都可能缺损或互相矛盾", "暴雨会提高河流水位，水闸状态影响县城低洼街区"],
      techLevel: "当代民用科技：手机、汽车、县级广播和老式磁带设备",
      supernaturalRules: ["提前播出的声音现象已被多人录到，但不保证内容准确，也没有证据证明它能决定未来"],
    },
    story: {
      premise: "长夏县是一座照常过日子的小城，只是旧电台开始收到带有未来日期的录音。家庭旧事、地方利益、河水风险和日常琐事与怪谈交错；玩家可以调查，也可以先处理生活里的其他问题。",
      centralConflict: "如果一段录音可能提前预告危险，谁有权决定是否公开？县里担心恐慌和责任，电台志愿者想让居民自救，居民更在意自己的名字为什么会出现在录音里。",
      canon: [
        "夜间电台收到过几段日期异常的录音，内容有可核验的细节，也有错误或缺漏。",
        "目前没人证明录音来自未来、恶作剧、旧磁带剪辑或某种设备干扰。",
        "县档案馆、水闸和停业电影院都有各自的维护与管理者，不会因为玩家调查而自动开放。",
        "长夏县居民有工作、家庭和旧关系；玩家的身份、记者证、亲属与立场没有预设。",
      ],
      milestones: [
        { id: "ls-next-date", title: "下一段录音", situation: "电台预约录制到一段标注明日日期的节目。主持人愿意分享片段，但完整母带还没有找到。", questId: questLetter },
        { id: "ls-archive-gap", title: "档案缺页", situation: "十二年前洪水的记录存在缺页，几位当事人对谁负责转移录音说法不同；查档需要建立信任或提出理由。" },
        { id: "ls-river-watch", title: "上涨的河水", situation: "连续降雨让水闸工人加班，低洼街坊需要决定是否提前转移物资。怪谈不能替代实际天气与准备。" },
        { id: "ls-town-relations", title: "熟人社会", situation: "夜市、旧电影院和电台串起居民的人情往来。帮助一户人家可能得罪另一户，沉默也会被理解成一种选择。" },
        { id: "ls-after-broadcast", title: "广播之后", situation: "即使录音来源得到解释，居民之间的责任、记忆和信任仍需要处理；小城生活不会随着谜底揭晓而停下。" },
      ],
      divergencePolicy: "未来录音是开放调查线索，不是固定恐怖剧情，也不是新手任务。允许玩家采访、检修设备、帮居民办事、核对档案、照看水闸、在夜市建立关系或暂时离开；只根据已经获得的录音、证词和实际天气推进，不宣称未经验证的超自然结论。玩家找到解释后继续回应当地生活和关系后果。",
    },
    ruleset: createDefaultRuleset(),
    attributeDefinitions: DEFAULT_ATTRIBUTES.map((a) => ({ ...a })),
    initialSkills: [{ skillId: skillFirstAid, level: 1 }],
    skills: [
      { id: skillInsight, name: "细节核对", description: "把时间、录音和证词放在一起比对。", type: "active", maxLevel: 5, cost: { resource: "mp", amount: 2 } },
      { id: skillFirstAid, name: "急救处理", description: "处理常见外伤并稳定伤者。", type: "active", target: "ally", cooldownTurns: 2, maxLevel: 5, cost: { resource: "stamina", amount: 3 }, effects: [{ kind: "heal", amount: "8 + 2 * level" }] },
    ],
    classes: [
      { id: clsReporter, name: "地方记者", description: "熟悉采访、核对来源和小城的人情规矩。", primaryAttributes: ["charisma", "perception"], growthCurve: { charisma: 1.2, perception: 1.1 } },
      { id: clsTechnician, name: "设备维修员", description: "能修录音机、发电机和老旧线路。", primaryAttributes: ["intelligence", "constitution"], growthCurve: { intelligence: 1.2, constitution: 1.1 } },
    ],
    races: [
      { id: raceLocal, name: "长夏本地人", description: "对街坊、店铺和旧地名有生活经验。", attributeModifiers: { charisma: 1 }, traits: ["本地人情"] },
      { id: raceVisitor, name: "外地来客", description: "不背负县城旧关系，更容易从陌生人的角度看待传闻。", attributeModifiers: { perception: 1 }, traits: ["局外视角"] },
    ],
    locations: [
      { id: loc.town, name: "长夏县城", description: "河边的老街和新修住宅区挤在一起，居民彼此多半认识。", type: "town", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.archive, name: "旧档案馆", description: "老县志、洪水记录和未编号磁带堆在一栋潮湿的旧楼里。", type: "interior", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.radio, name: "夜班电台", description: "县广播站的旧直播间，午夜后仍有人值守。", type: "interior", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.market, name: "河堤夜市", description: "小吃摊和旧货摊沿河堤排开，最近许多人在打听录音的事。", type: "town", dangerLevel: 1, discoveredByDefault: true },
      { id: loc.gate, name: "南闸水工站", description: "负责观测水位与控制闸门，暴雨时通宵有人值班。", type: "interior", dangerLevel: 2, discoveredByDefault: true },
      { id: loc.theater, name: "停业电影院", description: "停业多年的老影院，储藏室里留着县台早年的节目母带。", type: "special", dangerLevel: 2, discoveredByDefault: false },
    ],
    connections: [
      { id: uuid(), fromId: loc.town, toId: loc.archive, travelMinutes: 10, bidirectional: true },
      { id: uuid(), fromId: loc.town, toId: loc.radio, travelMinutes: 12, bidirectional: true },
      { id: uuid(), fromId: loc.town, toId: loc.market, travelMinutes: 8, bidirectional: true },
      { id: uuid(), fromId: loc.market, toId: loc.gate, travelMinutes: 20, bidirectional: true },
      { id: uuid(), fromId: loc.market, toId: loc.theater, travelMinutes: 15, bidirectional: true },
    ],
    factions: [
      { id: factionCounty, name: "长夏县事务会", description: "管理档案、广播与防汛设施，成员对信息公开程度意见不一。", defaultRelation: 0, relationsToOtherFactions: { [factionRadio]: 0 } },
      { id: factionRadio, name: "夜班电台互助社", description: "由主持人、维修志愿者和居民组成，夜里通过电台互通消息。", defaultRelation: 10, relationsToOtherFactions: { [factionCounty]: 0 } },
    ],
    items: [
      { id: itemRecorder, name: "手持录音机", category: "工具", description: "可换电池的旧录音机，磁带仓盖有一道裂纹。", rarity: "common", weight: 0.5, maxStack: 1, buyPrice: 160, sellPrice: 50, currencyId: yuan, equipSlot: "trinket", unique: false, tradeable: true, droppable: true, consumable: false },
      { id: itemTape, name: "日期错位的母带", category: "任务物品", description: "磁带标签写着明天的日期，录音里有一段被覆盖的空白。", rarity: "rare", weight: 0.1, maxStack: 1, currencyId: yuan, unique: true, tradeable: false, droppable: false, consumable: false },
      { id: itemFlashlight, name: "防水手电", category: "工具", description: "水闸巡检用手电，电量显示不太准。", rarity: "common", weight: 0.6, maxStack: 1, buyPrice: 80, sellPrice: 24, currencyId: yuan, equipSlot: "off_hand", unique: false, tradeable: true, droppable: true, consumable: false },
      { id: itemLetter, name: "未寄出的信", category: "任务物品", description: "信封上没有收件人，落款日期是十二年前那场洪水。", rarity: "uncommon", weight: 0.1, maxStack: 1, currencyId: yuan, unique: true, tradeable: false, droppable: false, consumable: false },
    ],
    currencies: [{ id: yuan, name: "人民币", symbol: "¥", exchangeRateToBase: 1 }],
    quests: [
      {
        id: questLetter, title: "明日来信", description: "调查夜班电台里那段日期异常的录音。先核实来源，再决定是否公开、保存或交给县里。", type: "main", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "核对录音", description: "与电台、档案和旧物件交叉核实。", objectives: [
          { objectiveId: "ls-talk-host", description: "向夜班主持人了解录音", type: "talk", targetId: npcHost, required: 1 },
          { objectiveId: "ls-reach-archive", description: "查阅旧档案馆", type: "reach", targetId: loc.archive, required: 1 },
          { objectiveId: "ls-find-tape", description: "取得日期错位的母带", type: "collect", targetId: itemTape, required: 1 },
        ] }],
        objectives: [
          { objectiveId: "ls-talk-host", description: "向夜班主持人了解录音", type: "talk", targetId: npcHost, required: 1 },
          { objectiveId: "ls-reach-archive", description: "查阅旧档案馆", type: "reach", targetId: loc.archive, required: 1 },
          { objectiveId: "ls-find-tape", description: "取得日期错位的母带", type: "collect", targetId: itemTape, required: 1 },
        ],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questLetter }], failureConditions: [], rewards: { experience: 250, currencies: { [yuan]: 300 } }, relatedCharacters: [npcHost, npcArchivist], relatedLocations: [loc.radio, loc.archive],
      },
      {
        id: questFlood, title: "闸门值夜", description: "水位监测表和自动警报的读数对不上。去现场了解情况，再由你决定如何协助值守。", type: "side", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "复核水位", description: "查看闸站读数并向值班工了解设备。", objectives: [
          { objectiveId: "ls-gate", description: "前往南闸水工站", type: "reach", targetId: loc.gate, required: 1 },
          { objectiveId: "ls-talk-worker", description: "询问水闸值班工", type: "talk", targetId: npcWorker, required: 1 },
        ] }],
        objectives: [
          { objectiveId: "ls-gate", description: "前往南闸水工站", type: "reach", targetId: loc.gate, required: 1 },
          { objectiveId: "ls-talk-worker", description: "询问水闸值班工", type: "talk", targetId: npcWorker, required: 1 },
        ],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questFlood }], failureConditions: [], rewards: { experience: 90, currencies: { [yuan]: 120 } }, relatedCharacters: [npcWorker], relatedLocations: [loc.gate],
      },
      {
        id: questFerry, title: "末班渡船", description: "老渡工一晚没回家，家人只知道他准备去停业电影院取一盘节目带。", type: "side", repeatable: false, prerequisites: [],
        stages: [{ stageIndex: 0, title: "寻找渡工", description: "去老影院看看他是否留下了消息。", objectives: [{ objectiveId: "ls-theater", description: "前往停业电影院", type: "reach", targetId: loc.theater, required: 1 }] }],
        objectives: [{ objectiveId: "ls-theater", description: "前往停业电影院", type: "reach", targetId: loc.theater, required: 1 }],
        successConditions: [{ kind: "questObjectivesCompleted", questId: questFerry }], failureConditions: [], rewards: { experience: 100, currencies: { [yuan]: 150 }, items: [{ itemId: itemLetter, quantity: 1 }] }, relatedCharacters: [npcWorker], relatedLocations: [loc.theater, loc.market],
      },
    ],
    endings: [],
    npcs: [
      { id: npcHost, name: "主持人·周眠", description: "夜班电台的兼职主持人，第一次录到异常节目后就开始自己留备份。", locationId: loc.radio, factionId: factionRadio, level: 2, personality: "说话温和，喜欢核对具体时间；不愿意把未经证实的传闻播给全县。" },
      { id: npcArchivist, name: "档案员·纪岚", description: "旧档案馆的合同管理员，知道哪些柜子曾在洪水后被临时封存。", locationId: loc.archive, factionId: factionCounty, level: 2, personality: "谨慎、讲流程，熟人拜托她时会多给一句提示，但不会随意泄露隐私。" },
      { id: npcWorker, name: "水闸工·段师傅", description: "南闸的老值班工，认识沿河住户，也记得十二年前的洪水。", locationId: loc.gate, factionId: factionCounty, level: 3, personality: "务实、重安全，先谈水位和设备，再谈怪谈；讨厌被要求背锅。" },
    ],
    intro: { openingTitle: "长夏县 · 午夜节目", openingNarration: "夜班电台的主持人周眠给你听了一段刚录下来的节目：磁带标签写着明天的日期，内容里有人报出一个月后才会停用的老桥名字。县档案馆的纪岚说相关磁带可能在洪水档案里；河堤那边，水闸工段师傅正为报警器的异常读数值夜。你可以追录音、帮忙查水闸、去夜市打听消息，或先处理自己的事。长夏县的日子照常往前过，传闻不会替你决定下一步。", tutorialSteps: [] },
    weeklyQuestPool: [
      { id: "ls-weekly-radio", title: "替电台送磁带", description: "把一盘节目备份送回夜班电台。", objectives: [{ objectiveId: "ls-weekly-station", description: "前往夜班电台", type: "reach", targetId: loc.radio, required: 1 }], rewards: { experience: 25, currencies: { [yuan]: 40 } }, relatedLocations: [loc.radio] },
      { id: "ls-weekly-gate", title: "水位巡查", description: "沿河堤走到水闸确认仪表读数。", objectives: [{ objectiveId: "ls-weekly-lock", description: "前往南闸水工站", type: "reach", targetId: loc.gate, required: 1 }], rewards: { experience: 35, currencies: { [yuan]: 60 } }, relatedLocations: [loc.gate] },
      { id: "ls-weekly-market", title: "夜市访谈", description: "向一位摊主了解最近的县城传闻。", objectives: [{ objectiveId: "ls-weekly-market", description: "前往河堤夜市", type: "reach", targetId: loc.market, required: 1 }], rewards: { experience: 30, currencies: { [yuan]: 50 } }, relatedLocations: [loc.market] },
    ],
    narrativeConfig: { ...createDefaultNarrativeConfig(), explorationFreedom: 0.9, npcProactivity: 0.7, freshness: 0.8, conflictIntensity: "medium" },
    memoryConfig: createDefaultMemoryConfig(),
    createdAt: now,
    updatedAt: now,
    schemaVersion: WORLD_SCHEMA_VERSION,
  };
}

export const longSummerTemplate: WorldTemplate = {
  id: "builtin.long-summer",
  name: "长夏来信",
  style: "mystery",
  summary: "现代小城开放式怪谈：调查日期错位的电台录音，也可以经营人情、协助防汛或先过自己的日子。",
  build: buildLongSummerWorld,
};
