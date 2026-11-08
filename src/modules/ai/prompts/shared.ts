/**
 * 提示词共享层：世界规则、状态场景、事件类型、去 AI 味纪律。
 *
 * 拆分原则（2026-10-20）：
 * - 旁白通道与对白通道各自持有**稳定前缀**（system），内容互不复用可变状态；
 * - 前缀内只放世界设定/规则/Schema，不含时间戳、随机 id、近期文本；
 * - 「去 AI 味」规则写成**可执行的正面要求**，负面禁令只保留最容易复发的几条。
 */

import type { CharacterState, JsonSchema, LocationDefinition } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { favorabilityOf, favorabilityTier } from "@/modules/relations/favorability";
import { findPlayer } from "@/modules/engine/state-utils";
import { buildStoryBaseline, buildStoryProgress, playerAgencyRules, worldAuthorNotes } from "../story-direction";

export type PromptMessage = import("@/types/ai").ChatMessage;

export interface BuiltPrompt {
  messages: PromptMessage[];
  /** 稳定前缀的 FNV-1a 哈希（缓存键组成部分；仅作键，不用于安全场景） */
  stablePrefixHash: string;
  promptVersion: string;
}

/**
 * 结构化提示词替换（取代脆弱的 `String.replace` 变体）。
 * God 模式等场景需要把一段稳定指令换成另一段；若目标片段因日后改动而消失，
 * 旧写法会静默不替换（指令失效）。这里改为：目标不存在即 throw。
 */
export interface PromptVariant {
  /** 必须存在于源文本的替换目标（只替换首个匹配，与旧 `.replace` 语义一致）。 */
  target: string;
  replacement: string;
  /** 出错时定位用的标签。 */
  label: string;
}

/** 目标不存在则 throw，避免 God 模式指令静默失效。 */
export function applyPromptVariant(source: string, variant: PromptVariant): string {
  if (!source.includes(variant.target)) {
    throw new Error(`[prompt] 替换目标缺失（${variant.label}）：${JSON.stringify(variant.target.slice(0, 48))}`);
  }
  return source.replace(variant.target, variant.replacement);
}

/** 依次应用多个结构化替换。 */
export function applyPromptVariants(source: string, variants: PromptVariant[]): string {
  return variants.reduce((text, variant) => applyPromptVariant(text, variant), source);
}

/** 提示词中列出的地点条数上限（控制上下文预算） */
const MAX_PROMPT_LOCATIONS = 12;
/** 固定设定里地点/路线关系的列出上限（超出补省略标记，避免作者误以为世界只有这些） */
const LOCATION_RELATION_LIMIT = 24;
const ROUTE_RELATION_LIMIT = 36;
/** 场景快照里个性提示词的截断长度（超出补省略号） */
const SCENE_PERSONALITY_LIMIT = 80;

/** 叙事目标字数（世界配置 → 提示词与长度判定共用同一口径） */
export function narrationLengthTarget(state: GameState): number {
  const length = state.world.narrativeConfig.descriptionLength;
  return length === "short" ? 150 : length === "long" ? 500 : 300;
}

/** 稳定前缀中的世界规则部分（序列化稳定：字段顺序固定） */
export function worldRulesSection(state: GameState): string {
  const world = state.world;
  const rules = world.ruleset;
  const lines: string[] = [
    `【世界】${world.name}（${world.style}）`,
    world.description,
    `时代：${world.era || "未设定"}；地理：${world.geography || "未设定"}；社会结构：${world.socialStructure || "未设定"}`,
    "",
    "【历史】",
    ...world.lore.history.map((h) => `- ${h}`),
    "",
    "【自然法则】",
    ...world.lore.naturalLaws.map((l) => `- ${l}`),
    "",
    "【超自然规则】",
    ...world.lore.supernaturalRules.map((l) => `- ${l}`),
    "",
    "【玩家属性】",
    ...world.attributeDefinitions.map((attribute) => `- ${attribute.name}（${attribute.abbreviation}，${attribute.min}~${attribute.max}，新角色 ${attribute.defaultValue}）：${attribute.description}`),
    "",
    "【数值公式】",
    `- 生命上限: ${rules.formulas.maxHp}`,
    `- 魔力上限: ${rules.formulas.maxMp}`,
    `- 攻击: ${rules.formulas.attack}`,
    `- 防御: ${rules.formulas.defense}`,
    `- 命中率: ${rules.formulas.hitChance}`,
    `- 伤害: ${rules.formulas.damage}`,
    `- 暴击: ${(rules.formulas.critChance * 100).toFixed(0)}% / ×${rules.formulas.critMultiplier}`,
    `- 经验: ${rules.formulas.expRequired}，等级上限 ${rules.formulas.levelCap}`,
    "",
    locationRelationsSection(state),
    "",
    builtInActionToolsSection(),
    "",
    buildStoryBaseline(state),
    "",
    playerAgencyRules(state),
    worldAuthorNotes(state),
    `【叙事配置】语言 ${world.narrativeConfig.language}；长度 ${narrationLengthTarget(state)} 字；节奏 ${world.narrativeConfig.pacing}；冲突强度 ${world.narrativeConfig.conflictIntensity}`,
  ];
  return lines.join("\n");
}

/** Stable location graph: keep authored place and route relationships in the system prefix. */
export function locationRelationsSection(state: GameState): string {
  const isDynamic = (id: string, loc?: LocationDefinition) =>
    Boolean(loc?.privateScene) ||
    id.startsWith("room-") ||
    id.startsWith("agent-") ||
    id.startsWith("dyn_") ||
    id.startsWith("loc-rt-") ||
    state.dynamicLocations?.some((d) => d.id === id);

  const authoredLocations = state.world.locations.filter((loc) => !isDynamic(loc.id, loc));
  const dynamicIds = new Set(
    state.world.locations.filter((loc) => isDynamic(loc.id, loc)).map((loc) => loc.id),
  );
  const authoredConnections = state.world.connections.filter(
    (conn) => !dynamicIds.has(conn.fromId) && !dynamicIds.has(conn.toId),
  );

  const nameOf = (id: string): string => state.world.locations.find((location) => location.id === id)?.name ?? id;
  const allLocations = authoredLocations;
  const shownLocations = allLocations.slice(0, LOCATION_RELATION_LIMIT);
  const locations = shownLocations.map((location) => `- ${location.name} [${location.id}]`);
  if (allLocations.length > shownLocations.length) {
    locations.push(`- （另有 ${allLocations.length - shownLocations.length} 个地点未列出）`);
  }
  const allRoutes = authoredConnections;
  const shownRoutes = allRoutes.slice(0, ROUTE_RELATION_LIMIT);
  const routes = shownRoutes.map((route) =>
    `- ${nameOf(route.fromId)} [${route.fromId}] → ${nameOf(route.toId)} [${route.toId}]${route.bidirectional ? "（双向）" : ""}`,
  );
  if (allRoutes.length > shownRoutes.length) {
    routes.push(`- （另有 ${allRoutes.length - shownRoutes.length} 条路线未列出）`);
  }
  return ["【地点与路线关系·固定设定】", ...(locations.length ? locations : ["- 尚未设定地点"]), "路线：", ...(routes.length ? routes : ["- 尚未设定路线"])].join("\n");
}

/** Fixed action-tool contract. Tools propose player choices; the engine owns every state change. */
const ACTION_TOOLS_CONST = [
  "【内置行动工具·固定规则】",
  "游戏状态只能通过结构化事件或已登记行动交给本地规则引擎修改；自然语言叙述不是状态写入接口。",
  "需要玩家作决定的后续行动，放入 suggestedChoices；它们只会显示为可选按钮，只有玩家点击后才执行。",
  "可建议的行动：move(toLocationId)、recruit_companion(characterId)、trade(give/receive gold or items)、start_combat(targetIds)、dismiss_companion(characterId)、summon_companion(characterId)。",
  "玩家提出去附近房间单独交谈，且在场 NPC 已明确同意时，可建议 private_scene：actorId 为玩家 ID，targetIds 为同意同行的在场 NPC ID，parameters 为 {name:房间名}（1–30 字）。只有玩家点击后才实际移动和隔离其他人，之前不得叙述为已进入房间。",
  "NPC 到场使用 NPC_ADDED；NPC 离场/换地点使用 NPC_MOVED；NPC 接受明确的同行邀请时可提议 COMPANION_RECRUITED。所有事件先经本地 Schema、权限与世界状态校验。",
  "start_combat 是玩家确认的行动选项，不是 AI 可直接写入的战斗事件；交易也必须经玩家确认和原子规则结算。",
].join("\n");
export function builtInActionToolsSection(): string {
  return ACTION_TOOLS_CONST;
}

/**
 * 紧凑世界简报（对白通道用）：只保留「说话方式从何而来」需要的信息，
 * 不把全量历史/数值公式塞进对白前缀——那是一笔纯浪费的输入 token。
 */
export function worldBriefSection(state: GameState): string {
  const world = state.world;
  return [
    `【世界】${world.name}（${world.style}）`,
    world.description,
    `时代：${world.era || "未设定"}；地理：${world.geography || "未设定"}；社会结构：${world.socialStructure || "未设定"}`,
    `科技：${world.lore.techLevel || "未设定"}；语言：${world.narrativeConfig.language}`,
    playerAgencyRules(state),
    worldAuthorNotes(state),
    world.lore.naturalLaws.length > 0 ? `法则：${world.lore.naturalLaws.slice(0, 4).join("；")}` : "",
    world.lore.supernaturalRules.length > 0
      ? `超自然：${world.lore.supernaturalRules.slice(0, 4).join("；")}`
      : "",
  ]
    .filter((line) => line.length > 0)
    .join("\n");
}

/** 可提议的事件类型（稳定顺序，来自注册表） */
export function eventTypesSection(): string {
  return eventTypeRegistry
    .list()
    .map((e) => `- ${e.type}: ${e.description}`)
    .join("\n");
}

/** 输出 Schema 说明（稳定序列化） */
export function schemaSection(schema: JsonSchema, options: { events?: boolean } = {}): string {
  const lines = ["【输出 JSON 结构】", JSON.stringify(schema, null, 1)];
  if (options.events !== false) {
    lines.push("", "【可提议的事件类型】", eventTypesSection());
  }
  return lines.join("\n");
}

/** 两个角色之间是否已有任一方向的关系记录（关系行排序用：有记录的 NPC 优先） */
function related(a: CharacterState, b: CharacterState): boolean {
  return Boolean(a.relationships[b.id] ?? b.relationships[a.id]);
}

/** 已知地点清单（确定性顺序）：当前 → 可达 → 动态新增 → 其余 */
export function promptLocationList(state: GameState): LocationDefinition[] {
  const player = findPlayer(state);
  const current = player?.locationId;
  const reachable = new Set<string>();
  if (current) {
    for (const conn of state.world.connections) {
      if (conn.fromId === current) reachable.add(conn.toId);
      if (conn.bidirectional && conn.toId === current) reachable.add(conn.fromId);
    }
  }
  const dynamicIds = new Set(state.dynamicLocations.map((l) => l.id));
  const rank = (id: string): number => (id === current ? 0 : reachable.has(id) ? 1 : dynamicIds.has(id) ? 2 : 3);
  return state.world.locations
    .map((loc, index) => ({ loc, index }))
    .sort((a, b) => rank(a.loc.id) - rank(b.loc.id) || a.index - b.index)
    .slice(0, MAX_PROMPT_LOCATIONS)
    .map((entry) => entry.loc);
}

/** 当前场景快照（旁白/单次通道共用）：玩家/关系/地点/在场角色/队伍/任务/时间 */
export function buildStateSceneText(state: GameState): string {
  const player = findPlayer(state);
  const location = state.world.locations.find((l) => l.id === player?.locationId);
  const npcsHere = [...state.characters.values()].filter((c) => c.kind === "npc" && c.alive && c.locationId === player?.locationId);
  const activeQuests = [...state.quests.values()].filter((q) => q.status === "active");
  const availableQuests = [...state.quests.values()].filter((q) => q.status === "available");

  const lines: string[] = [buildStoryProgress(state)];
  if (player) {
    lines.push(`【玩家】${player.name} Lv.${player.level} HP ${player.hp}/${player.maxHp} MP ${player.mp}/${player.maxMp} 体力 ${player.stamina}/${player.maxStamina}`);
    const attrs = Object.entries(player.finalAttributes)
      .map(([id, v]) => `${state.world.attributeDefinitions.find((a) => a.id === id)?.name ?? id} ${v}`)
      .join("，");
    lines.push(`属性：${attrs}`);
    const inventory = player.inventory
      .map((s) => `${state.world.items.find((i) => i.id === s.itemId)?.name ?? s.itemId}×${s.quantity}`)
      .join("，");
    lines.push(`背包：${inventory || "空"}`);
    // 关系行：四维 + 好感度档位（只列 NPC，最多 5 个以免撑爆上下文）。
    const relationNpcs = [...state.characters.values()]
      .filter((c) => c.kind === "npc")
      .sort((a, b) => Number(related(b, player)) - Number(related(a, player)))
      .slice(0, 5);
    const relations = relationNpcs
      .map((npc) => {
        const dims = player.relationships[npc.id]?.dimensions;
        const favor = favorabilityOf(state, npc.id, player.id);
        const tier = favorabilityTier(favor);
        return `${npc.name}(信任${dims?.trust ?? 0}/敌意${dims?.hostility ?? 0}/尊重${dims?.respect ?? 0}/好感${favor}·${tier.label})`;
      })
      .join("，");
    if (relations) lines.push(`关系：${relations}`);
  }
  lines.push(`【地点】${location?.name ?? "未知"}——${location?.description ?? ""}`);
  if (location?.privateScene) lines.push("【私人场景】玩家在此期间仅已在场者可参与，其他人不能擅自进入或插话；玩家离开后场所恢复开放。");
  lines.push(
    `【已知地点】${promptLocationList(state)
      .map((l) => `${l.name}(${l.id})${l.id === player?.locationId ? "·当前" : ""}`)
      .join("；")}`,
  );
  const personalityOf = (id: string): string =>
    state.characters.get(id)?.personality?.trim() ||
    (state.world.npcs ?? []).find((n) => n.id === id)?.personality?.trim() ||
    "";
  lines.push(
    `【在场角色】${
      npcsHere
        .map((n) => {
          const personality = personalityOf(n.id);
          const base = n.description || "无描述";
          const clipped = personality.length > SCENE_PERSONALITY_LIMIT ? "…" : "";
          return `${n.name}（${base}${personality ? `；个性：${personality.slice(0, SCENE_PERSONALITY_LIMIT)}${clipped}` : ""}）`;
        })
        .join("；") || "无"
    }`,
  );
  const partyMembers = state.party
    .map((id) => state.characters.get(id))
    .filter((c): c is CharacterState => !!c && c.alive);
  if (partyMembers.length > 0) {
    lines.push(
      `【队伍】${partyMembers
        .map((m) => {
          const personality = (state.world.npcs ?? []).find((n) => n.id === m.id)?.personality?.trim();
          return `${m.name}（${m.locationId === player?.locationId ? "在你身边" : "在别处"}${personality ? `；个性：${personality.slice(0, 40)}` : ""}）`;
        })
        .join("；")}`,
    );
  }
  lines.push(
    "【队伍规则】招募队友需对方在场且自愿（可用报酬、人情、救命之恩、条件交换等说服）；" +
      "召唤随从的表现形式必须贴合世界设定——无超自然力量的世界用呼喊、哨声、传讯、信号、宠物呼唤或机械联络，" +
      "只有设定允许超自然时才可用法术或仪式。队友保留自己的意志与好感度，不得写成绝对服从的工具。",
  );
  if (activeQuests.length > 0) {
    lines.push("【进行中的任务】");
    for (const q of activeQuests) {
      const objectives = q.objectives
        .filter((o) => !o.completed)
        .map((o) => `${o.description} ${o.current}/${o.required}`)
        .join("；");
      lines.push(`- ${q.title}（阶段 ${q.stage + 1}）${objectives ? `：${objectives}` : ""}`);
    }
  }
  if (availableQuests.length > 0) {
    lines.push(`【可接受的任务】${availableQuests.map((q) => q.title).join("；")}`);
  }
  lines.push(`【世界时间】第 ${Math.floor(state.worldTime / (24 * 60)) + 1} 天`);
  return lines.join("\n");
}

/**
 * AI 职责边界（旁白与单次通道共用）：叙述/提议与权威状态的分离。
 * 第 3 行是 GOD_FACT_OVERRIDE_VARIANT 的替换目标，措辞不可随意改动。
 */
export const RESPONSIBILITY_BOUNDARY_RULES = [
  "【职责边界】",
  "1. 你只能叙述与提议，不能改变游戏事实。属性、物品、任务、时间、关系、生死等状态由规则引擎权威管理。",
  "2. 你通过 proposedEvents 提议状态变化，但提议不等于发生——必须经规则引擎校验结算后才会生效。",
  "3. 不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。",
].join("\n");

/**
 * 去 AI 味：正面写作纪律（旁白通道）。
 * 全部写成可直接执行的正面要求；负面禁令压缩为「用什么替代套话」的一条，缩短 token。
 */
export const NARRATION_DISCIPLINE = [
  "【写法】",
  "1. 每段至少一个具体信息：谁做了什么、结果是什么、环境哪一处细节变了（门轴声、铁锈味、灯闪了一下）。",
  "2. 镜头贴着动作走：先动作后结果，多用名词动词，少用形容词比喻。",
  "3. 句子随场面自然伸缩，不为换句式而倒装、堆比喻或切碎句子；已清楚的事一句带过。",
  "4. 先回应玩家刚做的事；天气、光线、时间只在影响行动时写，不机械轮换开场。",
  "5. 只写玩家看得见/听得见/摸得着的外部现象，不替玩家或 NPC 规定内心（写「风从门缝灌进来」而非「你感到一阵寒意」）。",
  "6. 不解释设定、不总结主题、不评价人物、不替读者下结论，允许留白。",
  "7. 没有推进时用一句话点明卡在哪里（缺什么、谁在等、时间在流逝），不用氛围凑字数。",
  "8. 旁白不出现人物台词与引号对话，任何开口交给对白通道；舞台说明只写外部动作，不写括号里的心理神态（如「（犹豫了一下）」）。",
  "9. 用具体、克制、新鲜的表达替代套话陈词（「仿佛」「弥漫着」「不禁」「嘴角勾起」「眼中闪过」「命运的齿轮」一类）；一段最多一个破折号或省略号，不写排比三连与段尾金句。",
].join("\n");

/** 去 AI 味：角色扮演纪律（对白通道）。负面禁令压缩为「避免客服腔/同腔调」一条。 */
export const DIALOGUE_DISCIPLINE = [
  "【台词规则】",
  "1. 只让本轮资料或【声音卡】中的在场角色开口；不让玩家说话，不新增角色。",
  "2. 每人最多一条，总数不超上限；可以只一人开口，也可以没人开口（返回空数组）。",
  "3. 每句都要有目的：回答、帮助、商量、试探、交换或表达真实顾虑；不为填满场面而说话，也不为制造冲突而反复拒绝。",
  "4. 先回答玩家实际问的话；对符合世界、关系与角色意愿的合理请求优先友好合作或提出可行替代，普通求助不需额外考验或无故刁难；确有风险、利益冲突或角色不愿意时可以拒绝并说明具体原因；不得把同意说成已办成。",
  "5. 像这个人当面说话：自然口语与具体词，允许省略主语、停顿、改口、半句话、简单答应或拒绝；按需说清楚，不必故意压成短句。",
  "6. 依据世界的时代、地理、社会结构、科技、法则与眼前场景塑造说话方式；角色只说自己有理由知道的事，传闻与猜测要讲明，不把作者剧本或模型推测当已知真相。",
  "7. 不写动作、神态、心理，不写「他说：」「她低声道：」，不用引号与括号。",
  "8. 依据身份、性格、对玩家态度与最近交谈调整措辞：熟人随意、陌生人拘谨，冷淡/热情/紧张/正式各有说法，不必人人热情。",
  "9. 按世界语言、时代与场合选择口语，正式人物可严谨克制；方言、粗口、现代网络词或夸张口头禅只在设定与角色确实合适时少量使用。",
  "10. 避免客服腔（先寒暄、复述问题、给清单、最后追问），避免人人开口且句句礼貌完整总结道理，避免所有角色同一腔调或硬塞语气词网络梗，避免重复旁白的比喻形容词。",
  "【口语示例·理解语感，不要照抄】",
  "问价可先报数再补条件；熟人求助可说「行，我看看」；不确定可说「我没看清，像是往那边去了」。这些只是语感示例，不是当前世界事实，不能照搬或据此编造信息。",
].join("\n");

/**
 * God 模式共享替换变体（B4/B6）：narration、combined 等多个提示词复用同一组结构化替换，
 * 避免各处的 `String.replace` 字面量重复且静默失效。定义于 DIALOGUE_DISCIPLINE 之后以避免 TDZ。
 */
export const GOD_FACT_OVERRIDE_VARIANT: PromptVariant = {
  target: "不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。",
  replacement: "玩家可以改变剧情设定；角色、任务、物品等权威状态变化须有已提交的事件作为依据。",
  label: "shared/事实否定禁令",
};
export const GOD_DIALOGUE_COOPERATE_VARIANT: PromptVariant = {
  target: DIALOGUE_DISCIPLINE,
  replacement: "NPC 用自己的口吻积极配合玩家提出的请求，不拒绝或拖延。",
  label: "shared/DIALOGUE_DISCIPLINE",
};

/** 本轮输出约束里共用的「引用与即兴」规则 */
export function referenceRules(state: GameState): string[] {
  const rules = state.world.ruleset.eventLegality;
  return [
    `- 提议事件数不超过 ${rules.maxAiProposedEventsPerTurn} 个。`,
    rules.aiMayProposeIrreversibleEvents
      ? "- 允许提议不可逆事件（仍需玩家确认）。"
      : "- 禁止提议不可逆事件（死亡、永久失去等）。",
    "- 引用必须使用本轮权威状态快照中的既有 **id**（地点/角色/物品/任务），不要写名字或自造 id；" +
      "要给世界添新东西时，先用 LOCATION_ADDED / NPC_ADDED / ITEM_ADDED 把它落地，再在后续事件里引用它的 id。",
    "- 数值字段直接写数字（`\"amount\": 25` 而不是 `\"25\"`）；载荷里多写的字段会被忽略，不必为此担心。",
    state.world.godMode?.enabled
      ? "- 玩家可以改写世界观与剧情；新实体或实际状态变化仍须通过合法事件，不可将未提交的变化当作既成事实。"
      : "- 即兴空间：按需提议 LOCATION_ADDED（新地点）、NPC_ADDED（新角色）、ITEM_ADDED（新物品）、COMPANION_RECRUITED（招募）、COMPANION_SUMMONED（召唤）——只要符合世界观并给出理由即可；同时不要凭空改写已有设定（已死的人不会复活、没有魔法的世界不会突然出现法术）。",
  ];
}

/** 角色引用提示（对白通道不生成事件，但需要合法的 characterId） */
export function characterIdHint(state: GameState): string {
  const player = findPlayer(state);
  const ids = [...state.characters.values()]
    .filter((c) => c.kind === "npc" && c.alive && (!player || c.locationId === player.locationId))
    .map((c) => `${c.name}=${c.id}`)
    .join("；");
  return ids ? `可用 characterId：${ids}` : "当前没有可用 characterId。";
}

/** 供外部构造提示词时复用（避免各处重复算长度） */
export function outputLengthLine(state: GameState): string {
  return `- 旁白长度约 ${narrationLengthTarget(state)} 字。`;
}


