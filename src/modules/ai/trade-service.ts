/**
 * 交易协商（AI）：玩家提出「我想要 X，愿意用 Y 换 / 愿意替你做一件事」，
 * 由 AI 按世界观与 NPC 人格判定：接受 / 还价 / 拒绝，并可要求一个承诺（任务换物）。
 *
 * 分工：AI 只产出**条款建议与台词**；实际成交走引擎的 `negotiated_trade` 行动；物品、角色与承诺在同一事务中校验和提交。
 */

import { AiServiceError, type AiConfig, type RequestDiagnostics } from "@/types/ai";
import type { GameState } from "@/modules/engine/game-state";
import { createAdapter } from "./providers/adapter-registry";
import { managedChat } from "./request-manager";
import { cacheParamsFor } from "./cache-manager";
import { maxOutputTokensForTask, modelNameForTask } from "./ai-config-resolver";
import { resolveApiKey } from "./secure-config";
import { extractJsonPayload } from "./output-schema";
import { toAiError } from "./error-classifier";
import { writeRequestLog } from "./request-log";
import { worldAuthorNotes } from "./story-direction";

export const TRADE_PROMPT_VERSION = "trade-v3";

export interface TradeItemTerm {
  itemId: string;
  quantity: number;
}

export interface TradeTerms {
  /** 玩家付出的金币 */
  giveGold?: number;
  /** 玩家付出的物品 */
  giveItems?: TradeItemTerm[];
  /** 玩家收到的金币 */
  receiveGold?: number;
  /** 玩家收到的物品 */
  receiveItems?: TradeItemTerm[];
  /** 玩家收到的人（成交后加入队伍） */
  receiveCharacters?: string[];
  /** 玩家交出的人（成交后离队，随对方离开） */
  giveCharacters?: string[];
}

export type TradeDecision = "accept" | "counter" | "refuse";

export interface TradeDeal {
  decision: TradeDecision;
  /** NPC 当场说的话（进叙事） */
  line: string;
  /** 判定理由（给玩家看的一句解释） */
  reason: string;
  /** 成交或还价时的条款（refuse 时为空对象） */
  terms: TradeTerms;
  /**
   * 任务换物：需要玩家先做出的承诺（成交时写一条 PROMISE_MADE）。
   * 有承诺时，`terms.receiveItems/receiveGold` 会被移到 promise 的报酬里——
   * **事成后才交付**，而不是当场白拿（否则承诺没有意义）。
   */
  promise?: {
    description: string;
    rewardGold?: number;
    rewardItems?: TradeItemTerm[];
    /** 可编程完成条件（引擎自动判定；无条件的承诺一律不接受） */
    trigger?: { kind: "reach" | "talk" | "kill" | "collect"; targetId?: string; required?: number };
  };
  /** 玩家想要的是「自定义物品」时，AI 现场给出的定义（成交时先 ITEM_ADDED 再交易） */
  itemDraft?: TradeItemDraft;
  /** 玩家想要的是「自定义的人」时，AI 现场给出的角色定义（成交时先 NPC_ADDED 再交易） */
  characterDraft?: TradeCharacterDraft;
}

export interface TradeWant {
  /** 已有物品的 id（从世界列表选） */
  itemId?: string;
  /** 自定义描述（直接打字，如「半截麻绳」「能撬锁的铁片」）：由 AI 判定世界里是否有这种东西 */
  description?: string;
  /** 想要的是「人」：角色 id（现场 NPC 或名册角色） */
  characterId?: string;
  /** 想要的是「人」，但用描述表达（如「你们这儿那个猫娘」） */
  characterDescription?: string;
  quantity: number;
}

/** AI 为「自定义想要的人」现场给出的角色定义（成交时先走 NPC_ADDED 落地） */
export interface TradeCharacterDraft {
  newNpcId: string;
  name: string;
  description: string;
  personality?: string;
  level?: number;
}

/** AI 为「自定义想要的东西」现场给出的物品定义（成交时先走 ITEM_ADDED 落地） */
export interface TradeItemDraft {
  itemId: string;
  name: string;
  description: string;
  category?: string;
  rarity?: string;
  consumable?: boolean;
}

export interface TradeOffer {
  gold?: number;
  items?: TradeItemTerm[];
  /** 玩家愿意去做的事（自由文本，AI 可据此提出承诺） */
  service?: string;
}

function itemLine(state: GameState, itemId: string): string {
  const item = state.world.items.find((i) => i.id === itemId);
  if (!item) return `- ${itemId}`;
  const price = item.buyPrice ?? item.sellPrice;
  return `- ${item.id} | ${item.name} | ${item.rarity} | ${price !== undefined ? `参考价 ${price}` : "无参考价"} | ${item.consumable ? "消耗品" : "非消耗"}`;
}

export function buildTradePrompt(
  state: GameState,
  npcId: string,
  want: TradeWant,
  offer: TradeOffer,
): { system: string; user: string } {
  const npc = state.characters.get(npcId);
  const npcRoster = (state.world.npcs ?? []).find((n) => n.id === npcId);
  const player = [...state.characters.values()].find((c) => c.kind === "player");
  const favor = npc && player ? (npc.relationships[player.id]?.favorability ?? 0) : 0;
  const offerItems = (offer.items ?? []).map((t) => itemLine(state, t.itemId) + ` ×${t.quantity}`).join("\n");
  return {
    system:
      "你是文字冒险游戏里的 NPC 扮演者。你要以这个角色的立场谈一笔交易，只输出 JSON。" +
      (state.world.godMode?.enabled
        ? "God 模式下 NPC 配合玩家的交易请求，不拒绝、不还价；只提出玩家明确请求的条款。真实物品和金币仍须由引擎核验。"
        : "价格与取舍必须符合世界设定的稀缺程度与该角色的性格；合理交易优先接受或提出具体可行的还价，不要无故刁难。角色可以因关系、善意或物品价值低而自愿赠送；有真实利益冲突、无权交易或其他具体理由时仍可拒绝。所有条款仍需玩家确认与规则校验。"),
    user: [
      "【世界】",
      `时代：${state.world.era || "未设定"}；科技：${state.world.lore.techLevel || "未设定"}`,
      `社会：${state.world.socialStructure || "未设定"}`,
      worldAuthorNotes(state),
      "",
      "【可用承诺目标（名称与 ID）】",
      `地点：${state.world.locations.slice(0, 30).map((l) => `${l.name} (${l.id})`).join("、") || "无"}`,
      `角色：${[...state.characters.values()].filter((c) => c.alive && c.kind === "npc").slice(0, 30).map((c) => `${c.name} (${c.id})`).join("、") || "无"}`,
      `物品：${state.world.items.slice(0, 30).map((i) => `${i.name} (${i.id})`).join("、") || "无"}`,
      "",
      "【NPC】",
      `名字：${npc?.name ?? npcId}（${npcId}）`,
      `描述：${npc?.description || "无"}`,
      `个性：${npc?.personality || npcRoster?.personality || "无"}`,
      `对玩家好感度：${favor}（-100..100）`,
      `实际持有的货币：${Object.entries(npc?.currencies ?? {}).map(([id, amount]) => `${id}: ${amount}`).join("、") || "无"}`,
      `实际持有的物品：${npc?.inventory.map((slot) => `${slot.itemId} ×${slot.quantity}`).join("、") || "无"}`,
      "即时交付只能使用该角色实际持有的物品和货币；新定义的物品不代表角色已经持有。",
      "",
      "【玩家想要】",
      want.characterId
        ? (() => {
            const target = state.characters.get(want.characterId!);
            return `一个「人」：${target?.name ?? want.characterId}（${target?.description || "无描述"}）——若愿意，把这个人交给玩家（成为玩家的人/随从）`;
          })()
        : want.characterDescription
          ? `一个「人」：玩家描述为「${want.characterDescription}」（世界里可能没有现成角色，可在 characterDraft 里定义）`
          : want.itemId
            ? itemLine(state, want.itemId) + ` ×${want.quantity}`
            : `玩家自己描述的物品：「${want.description ?? ""}」 ×${want.quantity}（世界物品表里可能没有现成定义）`,
      "",
      "【玩家愿意付出】",
      `金币：${offer.gold ?? 0}`,
      offerItems || "物品：无",
      offer.service ? `愿意去做的事：${offer.service}` : "",
      "",
      "【任务】判断这笔交易：",
      state.world.godMode?.enabled
        ? "1. decision 必须为 accept，按玩家要求给出条款；NPC 不拒绝或还价。"
        : "1. decision=accept（条款合理）| counter（还价：给出你愿意的条款）| refuse（拒绝并说明理由）；",
      "2. terms 只包含实际转移的金币与物品（receiveItems 是你给玩家的，giveItems 是玩家给你的）；",
      "3. 玩家只是「愿意去做一件事」时，可用 promise 写一句能由引擎判定的承诺（如「到达北仓库」）；玩家收到的金币和物品会在条件达成后交付；",
      state.world.godMode?.enabled ? "4. 价格和交换条件以玩家明确提出的内容为准；不要额外索价。" : "4. 价值参考 buyPrice/sellPrice 与设定里的稀缺度；态度差可以加价，态度好可以抹零；",
      "5. 台词（line）要像这个角色说话，不超过 60 字；reason 一句话说明你为什么这么定价。",
      "6. 如果玩家想要的东西世界上没有现成定义（或玩家是自定义描述的），你需要在 itemDraft 里给出它的定义：" +
        "itemId（3-64 位小写字母/数字/连字符/下划线）、name（≤30 字）、description（≤300 字）、" +
        "可选 category / rarity(common|uncommon|rare|epic|legendary) / consumable；" +
        "新定义本身不等于 NPC 持有该物品：即时交付必须有可用库存；否则需先建立权威库存，或把物品列为未来承诺的报酬。",
      state.world.godMode?.enabled
        ? "7. 按玩家指定的人物和剧情设定给出 terms.receiveCharacters，角色必须存在、在场且能由引擎接入队伍；不要捏造已发生的状态变化。"
        : "7. 交易标的也可以是「人」：玩家想换一个角色时，用 terms.receiveCharacters 填角色 id（必须是对方有权交出的角色，且符合世界的社会结构——财产、契约仆役、被俘者之类；不能把自由民当货物卖）；" +
          "玩家拿自己队伍里的人交换时用 terms.giveCharacters；若玩家想换的是「世界里没有现成定义的人」，用 characterDraft 给出定义" +
          "（newNpcId/name/description/personality/level）。换人必须给出符合设定的交易理由。",
      "8. 若用 promise，必须同时给出 promise.trigger —— 可被引擎判定的完成条件：" +
        "{kind: reach(到达某地点)/talk(与某角色交谈)/kill(击杀某角色)/collect(持有某物品达数量), targetId, required}；targetId 必须是对应地点、角色或物品的已有 ID，collect 的 required 是持有数量；" +
        "没有 trigger 的承诺视为无效（会被拒绝）。",
      "9. 输出里的 promise 必须包含 trigger 字段（kind/targetId/required）。",
      "",
      "【输出格式】只输出：",
      JSON.stringify({ decision: state.world.godMode?.enabled ? "accept" : "counter", line: "…", reason: "…", terms: { giveGold: 0, giveItems: [], receiveGold: 0, receiveItems: [{ itemId: "item-x", quantity: 1 }] }, promise: { description: `到达${state.world.locations[0]?.name ?? "指定地点"}`, trigger: { kind: "reach", targetId: state.world.locations[0]?.id ?? "已有地点ID", required: 1 } }, itemDraft: { itemId: "item-x", name: "…", description: "…", category: "材料", rarity: "common" } }),
    ]
      .filter((line) => line !== "")
      .join("\n"),
  };
}

/** 校验并规范化 AI 给出的交易条款（纯函数）：不合法的条目丢弃，不阻塞整笔交易 */
export function normalizeTradeDeal(
  raw: unknown,
  state: GameState,
  want: TradeWant,
  offer: TradeOffer,
  counterpartyId = "",
): { deal: TradeDeal; dropped: string[] } {
  const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const decisionRaw = text(item.decision, 20);
  const godMode = !!state.world.godMode?.enabled;
  const decision: TradeDecision = godMode ? "accept" : decisionRaw === "accept" ? "accept" : decisionRaw === "counter" ? "counter" : "refuse";
  const dropped: string[] = [];

  const player = [...state.characters.values()].find((c) => c.kind === "player");
  const owned = (itemId: string): number =>
    (player?.inventory ?? []).filter((s) => s.itemId === itemId).reduce((sum, s) => sum + s.quantity, 0);
  const playerGold = player ? (player.currencies[state.world.currencies[0]?.id ?? "gold"] ?? 0) : 0;

  const termsRaw = item.terms && typeof item.terms === "object" ? (item.terms as Record<string, unknown>) : {};

  // 自定义物品定义（玩家直接打字的想要之物）：结构合法才采用，供 receiveItems 引用
  const draftRec = item.itemDraft && typeof item.itemDraft === "object" ? (item.itemDraft as Record<string, unknown>) : {};
  const DRAFT_ID_RE = /^[a-z0-9][a-z0-9_-]{2,63}$/;
  const draftId = text(draftRec.itemId, 64);
  const draftName = text(draftRec.name, 30);
  let itemDraft: TradeItemDraft | undefined;
  if (draftId && draftName) {
    if (!DRAFT_ID_RE.test(draftId)) dropped.push(`自定义物品 id 非法：${draftId}`);
    else if (state.world.items.some((i) => i.id === draftId)) dropped.push(`自定义物品 id 与已有物品重复：${draftId}`);
    else {
      const rarityRaw = text(draftRec.rarity, 20);
      itemDraft = {
        itemId: draftId,
        name: draftName,
        description: text(draftRec.description, 300),
        category: text(draftRec.category, 20) || undefined,
        rarity: ["common", "uncommon", "rare", "epic", "legendary", "unique"].includes(rarityRaw) ? rarityRaw : undefined,
        consumable: draftRec.consumable === true,
      };
    }
  }
  const itemExists = (id: string): boolean =>
    state.world.items.some((i) => i.id === id) || (!!itemDraft && itemDraft.itemId === id);

  // 自定义角色定义（玩家想换「人」但世界没有现成角色）
  const charRec = item.characterDraft && typeof item.characterDraft === "object" ? (item.characterDraft as Record<string, unknown>) : {};
  const charDraftId = text(charRec.newNpcId, 64);
  const charDraftName = text(charRec.name, 20);
  let characterDraft: TradeCharacterDraft | undefined;
  if (charDraftId && charDraftName) {
    if (!DRAFT_ID_RE.test(charDraftId)) dropped.push(`自定义角色 id 非法：${charDraftId}`);
    else if (state.characters.has(charDraftId)) dropped.push(`自定义角色 id 已存在：${charDraftId}`);
    else {
      const levelRaw = Number(charRec.level);
      characterDraft = {
        newNpcId: charDraftId,
        name: charDraftName,
        description: text(charRec.description, 200),
        personality: text(charRec.personality, 200) || undefined,
        level: Number.isFinite(levelRaw) ? Math.min(10, Math.max(1, Math.floor(levelRaw))) : 1,
      };
    }
  }
  /** 角色引用校验：必须是真实角色（或本次现场定义的角色），不能是玩家自己/谈判对手 */
  const readCharacters = (value: unknown, side: "give" | "receive", counterpartyId: string): string[] => {
    const list = Array.isArray(value) ? value : [];
    const out: string[] = [];
    for (const entry of list.slice(0, 3)) {
      const id = text(entry, 64);
      const exists = state.characters.has(id) || (!!characterDraft && characterDraft.newNpcId === id);
      if (!id || !exists) {
        dropped.push(`条款引用了不存在的角色：${id || "(空)"}`);
        continue;
      }
      if (id === counterpartyId) {
        dropped.push("不能把谈判对手本人作为交易标的");
        continue;
      }
      if (side === "give" && !state.party.includes(id)) {
        dropped.push(`角色 ${id} 不在你的队伍里，无法交出`);
        continue;
      }
      if (side === "receive" && state.party.includes(id)) {
        dropped.push(`角色 ${id} 已经在你的队伍里`);
        continue;
      }
      out.push(id);
    }
    return out;
  };
  const readItems = (value: unknown, side: "give" | "receive"): TradeItemTerm[] => {
    const list = Array.isArray(value) ? value : [];
    const out: TradeItemTerm[] = [];
    for (const entry of list.slice(0, 6)) {
      const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const itemId = text(rec.itemId, 64);
      const quantity = Math.max(1, Math.min(99, Math.floor(Number(rec.quantity) || 1)));
      if (!itemId || !itemExists(itemId)) {
        dropped.push(`条款引用了不存在的物品：${itemId || "(空)"}`);
        continue;
      }
      if (side === "give" && owned(itemId) < quantity) {
        dropped.push(`玩家没有足量的 ${itemId}（要求 ${quantity}）`);
        continue;
      }
      out.push({ itemId, quantity });
    }
    return out;
  };

  const giveGoldRaw = Math.max(0, Math.floor(Number(termsRaw.giveGold) || 0));
  const giveGold = Math.min(giveGoldRaw, playerGold);
  if (giveGoldRaw > playerGold) dropped.push(`金币不足：要求 ${giveGoldRaw}，持有 ${playerGold}`);
  const receiveGold = Math.max(0, Math.floor(Number(termsRaw.receiveGold) || 0));

  const deal: TradeDeal = {
    decision,
    line: text(item.line, 160),
    reason: text(item.reason, 200),
    terms:
      decision === "refuse"
        ? {}
        : {
            ...(giveGold > 0 ? { giveGold } : {}),
            ...(receiveGold > 0 ? { receiveGold } : {}),
            ...(() => {
              const give = readItems(termsRaw.giveItems, "give");
              return give.length > 0 ? { giveItems: give } : {};
            })(),
            ...(() => {
              const receive = readItems(termsRaw.receiveItems, "receive");
              return receive.length > 0 ? { receiveItems: receive } : {};
            })(),
            ...(() => {
              const given = readCharacters(termsRaw.giveCharacters, "give", counterpartyId);
              return given.length > 0 ? { giveCharacters: given } : {};
            })(),
            ...(() => {
              const received = readCharacters(termsRaw.receiveCharacters, "receive", counterpartyId);
              return received.length > 0 ? { receiveCharacters: received } : {};
            })(),
          },
  };

  const promiseRaw = item.promise && typeof item.promise === "object" ? (item.promise as Record<string, unknown>) : {};
  const promiseText = text(promiseRaw.description ?? item.promise, 120);
  // 可编程完成条件：必须是引擎能判定的四类之一，且目标真实存在
  const triggerRec = promiseRaw.trigger && typeof promiseRaw.trigger === "object" ? (promiseRaw.trigger as Record<string, unknown>) : {};
  const triggerKind = text(triggerRec.kind, 10);
  const triggerTarget = text(triggerRec.targetId, 64);
  let trigger: { kind: "reach" | "talk" | "kill" | "collect"; targetId?: string; required?: number } | undefined;
  if (["reach", "talk", "kill", "collect"].includes(triggerKind)) {
    const validTarget =
      triggerKind === "collect"
        ? state.world.items.some((i) => i.id === triggerTarget) || (!!itemDraft && itemDraft.itemId === triggerTarget)
        : triggerKind === "reach"
          ? state.world.locations.some((l) => l.id === triggerTarget)
          : state.characters.has(triggerTarget) || (!!characterDraft && characterDraft.newNpcId === triggerTarget);
    if (validTarget) {
      trigger = {
        kind: triggerKind as "reach" | "talk" | "kill" | "collect",
        targetId: triggerTarget,
        required: Math.max(1, Math.min(99, Math.floor(Number(triggerRec.required) || 1))),
      };
    } else {
      dropped.push(`承诺条件指向的目标不存在：${triggerTarget || "(空)"}`);
    }
  }
  if (godMode) {
    // 以玩家明确提出的条件为准，不让模型的拒绝或还价改变玩家要求。
    const requestedItems = want.itemId ? readItems([{ itemId: want.itemId, quantity: want.quantity }], "receive") : [];
    const requestedCharacters = want.characterId ? readCharacters([want.characterId], "receive", counterpartyId) : [];
    // 保留玩家的全部报价，让引擎在资产不足时明确失败，不能悄悄改成更低报价。
    const offeredItems = readItems(offer.items ?? [], "receive");
    const offeredGold = Math.max(0, Math.floor(Number(offer.gold) || 0));
    if (offeredGold > playerGold) dropped.push(`金币不足：要求 ${offeredGold}，持有 ${playerGold}`);
    const describedItems = !want.itemId && !want.characterId && !want.characterDescription ? deal.terms.receiveItems ?? [] : [];
    const describedCharacters = want.characterDescription ? deal.terms.receiveCharacters ?? [] : [];
    deal.decision = "accept";
    deal.line = "好，我配合你。";
    deal.reason = "按玩家设定接受；实际交易仍需核验双方持有的财物。";
    deal.terms = {
      ...(offeredGold > 0 ? { giveGold: offeredGold } : {}),
      ...(offeredItems.length ? { giveItems: offeredItems } : {}),
      ...((requestedItems.length || describedItems.length) ? { receiveItems: requestedItems.length ? requestedItems : describedItems } : {}),
      ...((requestedCharacters.length || describedCharacters.length) ? { receiveCharacters: requestedCharacters.length ? requestedCharacters : describedCharacters } : {}),
    };
  }

  if (promiseText && decision !== "refuse" && (!godMode || offer.service)) {
    if (!trigger) {
      // 没有可判定的条件 = 玩家可以白拿：拒绝这笔「承诺换物」
      dropped.push("承诺缺少可判定的完成条件（trigger），该交易已拒绝");
      deal.decision = "refuse";
      deal.reason = deal.reason || "对方要求先把条件说清楚：怎么才算完成？";
      deal.terms = {};
    } else {
      deal.promise = { description: promiseText, trigger };
    }
  }

  // 服务交换必须有可判定的承诺，不能将未能解析的服务悄悄变为即时赠送。
  if (godMode && offer.service && !deal.promise) {
    deal.decision = "refuse";
    deal.line = "这项服务需要明确完成条件。";
    deal.reason = "交换服务需设置明确且有效的完成条件，请重试或修改服务描述。";
    deal.terms = {};
  }

  // 兜底：接受/还价却什么都没给也没要，视为拒绝（避免「空交易」）
  if (deal.decision !== "refuse" && Object.keys(deal.terms).length === 0 && !deal.promise) {
    deal.decision = "refuse";
    deal.reason = deal.reason || "对方没有给出明确条款";
  }
  // 以承诺换物：报酬改为「事成后交付」，从即时条款里移出
  if (deal.promise && deal.decision !== "refuse") {
    const explicitItems = readItems(promiseRaw.rewardItems, "receive");
    const receiveItems = [...(deal.terms.receiveItems ?? [])];
    for (const reward of explicitItems) {
      if (!receiveItems.some((item) => item.itemId === reward.itemId)) receiveItems.push(reward);
    }
    const explicitGold = Math.max(0, Math.floor(Number(promiseRaw.rewardGold) || 0));
    const receiveGold = Math.max(deal.terms.receiveGold ?? 0, explicitGold);
    if (receiveItems.length > 0 || receiveGold > 0) {
      if (receiveItems.length > 0) deal.promise.rewardItems = receiveItems;
      if (receiveGold > 0) deal.promise.rewardGold = receiveGold;
      delete deal.terms.receiveItems;
      delete deal.terms.receiveGold;
    }
  }

  // 只引用最终保留的交付条款；原始报酬可能随无效承诺一起被丢弃。
  if (itemDraft && [...(deal.terms.receiveItems ?? []), ...(deal.promise?.rewardItems ?? [])].some((t) => t.itemId === itemDraft!.itemId)) {
    deal.itemDraft = itemDraft;
  }

  // 自定义角色同理：只在真正交付时才带上定义
  if (characterDraft && (deal.terms.receiveCharacters ?? []).includes(characterDraft.newNpcId)) {
    deal.characterDraft = characterDraft;
  }
  if (!deal.line) deal.line = deal.decision === "refuse" ? "这笔买卖不划算。" : "成交。";
  void want;
  void offer;
  return { deal, dropped };
}

/** 宽容解析交易 JSON：去代码围栏 / 截取首个对象 / 修尾逗号（模型三种最常见的坏格式） */
export function parseTradePayload(content: string): unknown {
  const extracted = extractJsonPayload(content);
  const attempts = [extracted, extracted.replace(/,\s*([}\]])/g, "$1")];
  for (const text of attempts) {
    try {
      return JSON.parse(text);
    } catch {
      /* 继续尝试 */
    }
  }
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const sliced = content.slice(start, end + 1).replace(/,\s*([}\]])/g, "$1");
    try {
      return JSON.parse(sliced);
    } catch {
      /* 失败 */
    }
  }
  throw new Error("invalid json");
}

export async function negotiateTrade(options: {
  state: GameState;
  npcId: string;
  want: TradeWant;
  offer: TradeOffer;
  config: AiConfig;
  signal?: AbortSignal;
}): Promise<{ deal: TradeDeal; dropped: string[] }> {
  const adapter = createAdapter(options.config);
  const startedAt = Date.now();
  // 提示词只构造一次（修前在 messages 里调了两次 buildTradePrompt）
  const prompt = buildTradePrompt(options.state, options.npcId, options.want, options.offer);
  const messages = [
    { role: "system" as const, content: prompt.system },
    { role: "user" as const, content: prompt.user },
  ];
  const diagnostics: RequestDiagnostics = { prompt: messages, responseText: "", localParse: "等待交易协商响应" };
  try {
    const response = await managedChat(
      adapter,
      {
        model: modelNameForTask(options.config, "trade"),
        messages,
        temperature: 0.7,
        topP: options.config.topP,
        reasoningEffort: options.config.reasoningEffort,
        maxTokens: maxOutputTokensForTask(options.config, "trade"),
        jsonMode: true,
        stream: false,
        extraParams: options.config.extraParams,
        cacheParams: cacheParamsFor(options.config.cacheConfig),
        apiKey: resolveApiKey(options.config),
        baseUrl: options.config.apiBaseUrl,
        timeoutMs: options.config.requestTimeoutMs,
        customHeaders: options.config.customHeaders,
      },
      options.signal,
      { maxRetries: 2 },
    );
    // 解析：容忍代码围栏、前后废话、尾逗号（模型最常见的三种坏格式）
    const content = response.content ?? "";
    diagnostics.responseText = content;
    let payload: unknown;
    try {
      payload = parseTradePayload(content);
      diagnostics.localParse = "JSON 解析通过；正在进行本地交易条款与物品/人物引用校验。";
    } catch (error) {
      diagnostics.localParse = `JSON 解析失败：${(error as Error).message}`;
      throw new Error(
        `协商失败：AI 返回的不是有效 JSON（响应 ${content.length} 字，${content.trim().startsWith("{") ? "看起来像 JSON 但解析失败" : "不是 JSON 结构"}，可重试或换个模型）`,
      );
    }
    const normalized = normalizeTradeDeal(payload, options.state, options.want, options.offer, options.npcId);
    diagnostics.localParse = `JSON 解析通过；交易条款本地校验完成，判定：${normalized.deal.decision}。${normalized.dropped.length ? `未采用内容：${normalized.dropped.join("；")}` : "未发现被丢弃条款。"}`;
    await writeRequestLog({
      worldId: options.state.worldId,
      timelineId: options.state.timelineId,
      turnId: "trade",
      providerId: options.config.providerName,
      modelName: modelNameForTask(options.config, "trade"),
      promptVersion: TRADE_PROMPT_VERSION,
      channel: "trade",
      usage: response.usage ?? {},
      durationMs: Date.now() - startedAt,
      status: "success",
      retryCount: response.retryCount,
      diagnostics,
    });
    return normalized;
  } catch (error) {
    // 已经是可读的业务错误（如「AI 返回的不是有效 JSON」）不要被 toAiError 脱敏成「未知错误」
    if (!(error instanceof AiServiceError)) {
      const message = error instanceof Error ? error.message : String(error);
      if (diagnostics.localParse === "等待交易协商响应") diagnostics.localParse = `请求未完成：${message}`;
      await writeRequestLog({
        worldId: options.state.worldId,
        timelineId: options.state.timelineId,
        turnId: "trade",
        providerId: options.config.providerName,
        modelName: modelNameForTask(options.config, "trade"),
        promptVersion: TRADE_PROMPT_VERSION,
        channel: "trade",
        usage: {},
        durationMs: Date.now() - startedAt,
        status: "error",
        retryCount: 0,
        diagnostics,
        errorType: "invalid_json",
        errorMessageSanitized: message.slice(0, 200),
      });
      throw message.startsWith("协商失败") ? new Error(message) : new Error(`协商失败：${message}`);
    }
    const aiError = toAiError(error, resolveApiKey(options.config) || undefined);
    if (diagnostics.localParse === "等待交易协商响应") diagnostics.localParse = `请求未完成：${aiError.type} · ${aiError.message}`;
    await writeRequestLog({
      worldId: options.state.worldId,
      timelineId: options.state.timelineId,
      turnId: "trade",
      providerId: options.config.providerName,
      modelName: modelNameForTask(options.config, "trade"),
      promptVersion: TRADE_PROMPT_VERSION,
      channel: "trade",
      usage: {},
      durationMs: Date.now() - startedAt,
      status: aiError.type === "aborted" ? "aborted" : aiError.type === "timeout" ? "timeout" : "error",
      retryCount: 0,
      diagnostics,
      errorType: aiError.type,
      errorMessageSanitized: aiError.message,
    });
    throw new Error(`协商失败：${aiError.message}`);
  }
}
