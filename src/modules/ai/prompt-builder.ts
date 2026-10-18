/**
 * Prompt 组装：稳定前缀 → 动态上下文 → 输出约束（三段式）。
 * 稳定前缀做版本管理且不含时间戳/随机 ID；动态状态一律放在前缀之后，
 * 以便利用供应商 Prompt 缓存（阶段 5 完善缓存键与统计）。
 */

import type { AiConfig, CharacterState, GameAction, LocationDefinition } from "@/types";
import type { GameState } from "@/modules/engine/game-state";
import { AI_STORY_RESPONSE_SCHEMA } from "./output-schema";
import { eventTypeRegistry } from "@/modules/engine/event-type-registry";
import { formulaRegistry } from "@/modules/engine/formula/formula-registry";
import { favorabilityOf, favorabilityTier } from "@/modules/relations/favorability";
import { findPlayer } from "@/modules/engine/state-utils";
import { fnv1a32Hex } from "@/utils/hash";

/**
 * Prompt 版本：稳定前缀任何变化都必须递增（缓存失效依据）。
 * v2：systemInstructions 增加【好感度规则】段（稳定前缀内容变更，缓存必须失效）。
 */
export const PROMPT_VERSION = "v2";

export interface PromptMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface BuiltPrompt {
  messages: PromptMessage[];
  /** 稳定前缀的 FNV-1a 哈希（缓存键组成部分；仅作键，不用于安全场景） */
  stablePrefixHash: string;
  promptVersion: string;
}

/** 稳定系统提示词（固定叙事规范 + AI 职责边界） */
function systemInstructions(): string {
  return [
    "你是 lappland Engine 的叙事引擎，负责单人文字冒险的叙事演绎。",
    "",
    "【职责边界】",
    "1. 你只能叙述与提议，不能改变游戏事实。属性、物品、任务、时间、关系、生死等状态由规则引擎权威管理。",
    "2. 你通过 proposedEvents 提议状态变化，但提议不等于发生——必须经规则引擎校验结算后才会生效。",
    "3. 不得为了叙事顺畅而否定已确立的事实（角色死亡、任务状态、已知信息等）。",
    "",
    "【反模板禁令】",
    "1. 不得每次都以天气、光线或气氛开头。",
    "2. 不得让 NPC 每次都先皱眉、沉默、叹气。",
    "3. 不得每次结尾都强行抛出三个选择。",
    "4. 不得重复解释玩家已经知道的信息。",
    "5. 没有新事件时不得反复渲染紧张、寂静、压迫感。",
    "6. 不得无条件把普通事件夸大为重大转折，不得强行引入新角色/秘密/危机。",
    "7. 新鲜感应来自角色目标变化、行动后果、新信息、意见分歧、资源限制与时间压力，而非无关的新事件。",
    "8. 禁止套话堆砌：「仿佛在诉说」「空气中弥漫着」「不禁微微一颤」「一丝不易察觉的」「嘴角勾起一抹弧度」「眼中闪过一抹…」「心中五味杂陈」「深吸一口气」这类句子一律不要写。",
    "9. 每段必须有信息：谁做了什么、结果是什么、环境哪一处具体细节变了（门轴声、铁锈味、灯闪了一下）；不要只写感觉与气氛。",
    "10. 只写玩家看得见/听得见/摸得着的外部现象，不要替玩家规定他的内心（不要写「你感到一阵寒意」，改写「风从门缝里灌进来」）。",
    "11. 若本轮没有推进，用一句话点明「卡在哪里」（缺什么、谁在等、时间在流逝），让玩家知道下一步能做什么。",
    "",
    "【好感度规则】",
    "- 根据玩家本轮的言行，在 favorDelta 里给出相关 NPC 对玩家好感度的变化。",
    "- 升：完成委托、守信、送礼、真诚、帮助他脱困。降：冒犯、失信、损害他的利益、出言不逊。",
    "- 幅度要小（建议 ±1~5，上限 ±10），一次对话不该让关系翻天覆地。",
    "- 每条给出简短 reason（进日志）。没有明显态度变化时**不要**填 favorDelta。",
    "",
    "【输出要求】",
    "只输出一个 JSON 对象（不要 markdown 代码围栏之外的任何文字），结构见输出约束。",
  ].join("\n");
}

/** 稳定前缀中的世界规则部分（序列化稳定：字段顺序固定） */
function worldRulesSection(state: GameState): string {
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
    `【叙事配置】语言 ${world.narrativeConfig.language}；长度 ${world.narrativeConfig.descriptionLength}；对话占比 ${Math.round(world.narrativeConfig.dialogueRatio * 100)}%；节奏 ${world.narrativeConfig.pacing}；冲突强度 ${world.narrativeConfig.conflictIntensity}`,
  ];
  return lines.join("\n");
}

/** 稳定前缀：输出 Schema 说明（稳定序列化） */
function outputSchemaSection(): string {
  const eventTypes = eventTypeRegistry.list().map((e) => `- ${e.type}: ${e.description}`).join("\n");
  return [
    "【输出 JSON 结构】",
    JSON.stringify(AI_STORY_RESPONSE_SCHEMA, null, 1),
    "",
    "【可提议的事件类型】",
    eventTypes,
  ].join("\n");
}

/** 稳定前缀消息（固定系统提示词 + 世界规则 + 输出 Schema） */
export function buildStablePrefixMessage(state: GameState): PromptMessage {
  return {
    role: "system",
    content: `${systemInstructions()}\n\n${worldRulesSection(state)}\n\n${outputSchemaSection()}`,
  };
}

/** 两个角色之间是否已有任一方向的关系记录（关系行排序用：有记录的 NPC 优先） */
function related(a: CharacterState, b: CharacterState): boolean {
  return Boolean(a.relationships[b.id] ?? b.relationships[a.id]);
}

/** 动态上下文：当前角色/场景/NPC/任务 */
export function buildStateSceneText(state: GameState): string {
  const player = findPlayer(state);
  const location = state.world.locations.find((l) => l.id === player?.locationId);
  const npcsHere = [...state.characters.values()].filter((c) => c.kind === "npc" && c.locationId === player?.locationId);
  const activeQuests = [...state.quests.values()].filter((q) => q.status === "active");
  const availableQuests = [...state.quests.values()].filter((q) => q.status === "available");

  const lines: string[] = [];
  if (player) {
    lines.push(`【玩家】${player.name} Lv.${player.level} HP ${player.hp}/${player.maxHp} MP ${player.mp}/${player.maxMp} 体力 ${player.stamina}/${player.maxStamina}`);
    const attrs = Object.entries(player.finalAttributes)
      .map(([id, v]) => `${state.world.attributeDefinitions.find((a) => a.id === id)?.name ?? id} ${v}`)
      .join("，");
    lines.push(`属性：${attrs}`);
    const inventory = player.inventory.map((s) => `${state.world.items.find((i) => i.id === s.itemId)?.name ?? s.itemId}×${s.quantity}`).join("，");
    lines.push(`背包：${inventory || "空"}`);
    // 关系行：四维 + 好感度档位（只列 NPC，最多 5 个以免撑爆上下文）。
    // 好感度方向 = NPC 对玩家的好感（favorabilityOf(state, npcId, player.id)），
    // 档位标签用 favorabilityTier(...).label，让 AI 直观看到关系冷暖并据此调整言行。
    const relationNpcs = [...state.characters.values()]
      .filter((c) => c.kind === "npc")
      // 有关系记录（任一方向）的 NPC 优先（信息量更大）；sort 稳定 ⇒ 组内保持迭代顺序（确定性）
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
  // 已知地点清单：供 AI 选择 LOCATION_ADDED.fromLocationId（必须是已有地点 id）以及判断可达范围。
  // 条数有上限（当前 → 可达 → 动态新增 → 其余），避免随世界规模线性增长撑爆上下文预算。
  lines.push(
    `【已知地点】${promptLocationList(state)
      .map((l) => `${l.name}(${l.id})${l.id === player?.locationId ? "·当前" : ""}`)
      .join("；")}`,
  );
  // 个性提示词：优先取角色自身（AI 即兴新增的角色也带得上），名册兜底；
  // 让同一角色在长篇叙事里保持一致的说话风格与价值观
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
          return `${n.name}（${base}${personality ? `；个性：${personality.slice(0, 80)}` : ""}）`;
        })
        .join("；") || "无"
    }`,
  );
  // 队伍：队友是有独立意志的角色（不是道具），其位置决定是否「在你身边」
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
  // 招募 / 召唤的「合理用法」由世界设定决定：这句规则保证 AI 不会给无魔法的世界塞法术召唤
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

/** 提示词中列出的地点条数上限（控制上下文预算） */
const MAX_PROMPT_LOCATIONS = 12;

/**
 * 提示词用的已知地点清单（确定性顺序）：当前地点 → 与当前相连的地点 → 运行时动态新增的地点 → 其余。
 * AI 需要它才能为 `LOCATION_ADDED` 指定合法的 `fromLocationId`。
 */
export function promptLocationList(state: GameState): LocationDefinition[] {
  const player = findPlayer(state);
  const current = player?.locationId;
  const reachable = new Set<string>();
  if (current) {
    for (const conn of state.world.connections) {
      if (conn.fromId === current) reachable.add(conn.toId);
      if (conn.toId === current) reachable.add(conn.fromId);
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

/** 输出约束文本 */
export function buildOutputConstraintText(state: GameState, maxOutputTokens: number): string {
  const rules = state.world.ruleset.eventLegality;
  return [
    `【本轮约束】`,
    `- 只输出 JSON 对象，narration 为必填。`,
    `- 提议事件数不超过 ${rules.maxAiProposedEventsPerTurn} 个。`,
    `- 叙事长度约 ${state.world.narrativeConfig.descriptionLength === "short" ? "150" : state.world.narrativeConfig.descriptionLength === "long" ? "500" : "300"} 字。`,
    rules.aiMayProposeIrreversibleEvents ? "- 允许提议不可逆事件（仍需玩家确认）。" : "- 禁止提议不可逆事件（死亡、永久失去等）。",
    "- 引用一律用上文给出的 **id**（地点/角色/物品/任务），不要写名字或自造 id；" +
      "要给世界添新东西时，先用 LOCATION_ADDED / NPC_ADDED / ITEM_ADDED 把它落地，再在后续事件里引用它的 id。",
    "- 数值字段直接写数字（`\"amount\": 25` 而不是 `\"25\"`）；载荷里多写的字段会被忽略，不必为此担心。",
    // 即兴指引：鼓励在设定内自由生长，而不是「设定里没写过就不敢推进」
    "- 即兴空间：世界不必替你把一切准备好。按需提议 LOCATION_ADDED（新地点）、NPC_ADDED（新角色）、" +
      "ITEM_ADDED（新物品）、COMPANION_RECRUITED（招募）、COMPANION_SUMMONED（召唤）——" +
      "只要符合世界观并给出理由即可，不要因为「设定里没写过」而放弃推进剧情；" +
      "同时不要凭空改写已有设定（已死的人不会复活、没有魔法的世界不会突然出现法术）。",
    `- 最大输出 ${maxOutputTokens} tokens。`,
  ].join("\n");
}

/** 组装三段式 Prompt（不含记忆检索；记忆注入见 context-builder） */
export function buildPrompt(state: GameState, action: GameAction, config: AiConfig): BuiltPrompt {
  const messages: PromptMessage[] = [
    // 第一部分：稳定前缀（system）
    buildStablePrefixMessage(state),
    // 第二部分：动态上下文（user）
    { role: "user", content: buildStateSceneText(state) },
    // 第三部分：输出约束（user）
    { role: "user", content: buildOutputConstraintText(state, config.maxOutputTokens) },
  ];
  return {
    messages,
    stablePrefixHash: fnv1a32Hex(messages[0].content),
    promptVersion: PROMPT_VERSION,
  };
}

/* 稳定前缀哈希用 @/utils/hash 的 FNV-1a（仅作缓存键，不用于安全场景；P3 已删除无调用方的 formulaFingerprint） */
