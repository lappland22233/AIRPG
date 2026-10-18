/**
 * 交易协商（AI）：玩家提出「我想要 X，愿意用 Y 换 / 愿意替你做一件事」，
 * 由 AI 按世界观与 NPC 人格判定：接受 / 还价 / 拒绝，并可要求一个承诺（任务换物）。
 *
 * 分工：AI 只产出**条款建议与台词**；实际成交仍走引擎的 `trade` 行动（原子校验：
 * 物品存在、数量足够、货币足够），承诺走 `PROMISE_MADE` 事件，因此不会凭空造物。
 */

import type { AiConfig } from "@/types/ai";
import type { GameState } from "@/modules/engine/game-state";
import { createAdapter } from "./providers/adapter-registry";
import { managedChat } from "./request-manager";
import { cacheParamsFor } from "./cache-manager";
import { resolveApiKey } from "./secure-config";
import { extractJsonPayload } from "./output-schema";
import { toAiError } from "./error-classifier";
import { writeRequestLog } from "./request-log";

export const TRADE_PROMPT_VERSION = "trade-v1";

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
  /** 任务换物：需要玩家先做出的承诺（成交时写一条 PROMISE_MADE） */
  promise?: { description: string };
}

export interface TradeWant {
  itemId: string;
  quantity: number;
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
      "价格与取舍必须符合世界设定的稀缺程度与该角色的性格；不得无条件赠送，也不得凭空拒绝合理交易。",
    user: [
      "【世界】",
      `时代：${state.world.era || "未设定"}；科技：${state.world.lore.techLevel || "未设定"}`,
      `社会：${state.world.socialStructure || "未设定"}`,
      "",
      "【NPC】",
      `名字：${npc?.name ?? npcId}`,
      `描述：${npc?.description || "无"}`,
      `个性：${npc?.personality || npcRoster?.personality || "无"}`,
      `对玩家好感度：${favor}（-100..100）`,
      "",
      "【玩家想要】",
      itemLine(state, want.itemId) + ` ×${want.quantity}`,
      "",
      "【玩家愿意付出】",
      `金币：${offer.gold ?? 0}`,
      offerItems || "物品：无",
      offer.service ? `愿意去做的事：${offer.service}` : "",
      "",
      "【任务】判断这笔交易：",
      "1. decision=accept（条款合理）| counter（还价：给出你愿意的条款）| refuse（拒绝并说明理由）；",
      "2. terms 只包含实际转移的金币与物品（receiveItems 是你给玩家的，giveItems 是玩家给你的）；",
      "3. 玩家只是「愿意去做一件事」时，可用 promise 写一句**可验收**的承诺（如「把北仓库的门锁修好」），并给 items 作为预付或事后交付；",
      "4. 价值参考 buyPrice/sellPrice 与设定里的稀缺度；态度差可以加价，态度好可以抹零；",
      "5. 台词（line）要像这个角色说话，不超过 60 字；reason 一句话说明你为什么这么定价。",
      "",
      "【输出格式】只输出：",
      '{"decision":"counter","line":"…","reason":"…","terms":{"giveGold":0,"giveItems":[],"receiveGold":0,"receiveItems":[{"itemId":"item-x","quantity":1}]},"promise":{"description":"…"}}',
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
): { deal: TradeDeal; dropped: string[] } {
  const item = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const text = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");
  const decisionRaw = text(item.decision, 20);
  const decision: TradeDecision = decisionRaw === "accept" ? "accept" : decisionRaw === "counter" ? "counter" : "refuse";
  const dropped: string[] = [];

  const player = [...state.characters.values()].find((c) => c.kind === "player");
  const owned = (itemId: string): number =>
    (player?.inventory ?? []).filter((s) => s.itemId === itemId).reduce((sum, s) => sum + s.quantity, 0);
  const playerGold = player ? (player.currencies[state.world.currencies[0]?.id ?? "gold"] ?? 0) : 0;

  const termsRaw = item.terms && typeof item.terms === "object" ? (item.terms as Record<string, unknown>) : {};
  const readItems = (value: unknown, side: "give" | "receive"): TradeItemTerm[] => {
    const list = Array.isArray(value) ? value : [];
    const out: TradeItemTerm[] = [];
    for (const entry of list.slice(0, 6)) {
      const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const itemId = text(rec.itemId, 64);
      const quantity = Math.max(1, Math.min(99, Math.floor(Number(rec.quantity) || 1)));
      if (!itemId || !state.world.items.some((i) => i.id === itemId)) {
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
          },
  };

  const promiseRaw = item.promise && typeof item.promise === "object" ? (item.promise as Record<string, unknown>) : {};
  const promiseText = text((promiseRaw as Record<string, unknown>).description ?? item.promise, 120);
  if (promiseText && decision !== "refuse") deal.promise = { description: promiseText };

  // 兜底：接受/还价却什么都没给也没要，视为拒绝（避免「空交易」）
  if (deal.decision !== "refuse" && Object.keys(deal.terms).length === 0 && !deal.promise) {
    deal.decision = "refuse";
    deal.reason = deal.reason || "对方没有给出明确条款";
  }
  if (!deal.line) deal.line = deal.decision === "refuse" ? "这笔买卖不划算。" : "成交。";
  void want;
  void offer;
  return { deal, dropped };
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
  try {
    const response = await managedChat(
      adapter,
      {
        model: options.config.modelName,
        messages: [
          { role: "system", content: buildTradePrompt(options.state, options.npcId, options.want, options.offer).system },
          { role: "user", content: buildTradePrompt(options.state, options.npcId, options.want, options.offer).user },
        ],
        temperature: 0.7,
        topP: options.config.topP,
        maxTokens: 1200,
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
    let payload: unknown;
    try {
      payload = JSON.parse(extractJsonPayload(response.content));
    } catch {
      throw new Error("协商失败：AI 返回的不是有效 JSON（可重试）");
    }
    await writeRequestLog({
      worldId: options.state.worldId,
      timelineId: options.state.timelineId,
      turnId: "trade",
      providerId: options.config.providerName,
      modelName: options.config.modelName,
      promptVersion: TRADE_PROMPT_VERSION,
      usage: response.usage ?? {},
      durationMs: Date.now() - startedAt,
      status: "success",
      retryCount: response.retryCount,
    });
    return normalizeTradeDeal(payload, options.state, options.want, options.offer);
  } catch (error) {
    const aiError = toAiError(error, resolveApiKey(options.config) || undefined);
    await writeRequestLog({
      worldId: options.state.worldId,
      timelineId: options.state.timelineId,
      turnId: "trade",
      providerId: options.config.providerName,
      modelName: options.config.modelName,
      promptVersion: TRADE_PROMPT_VERSION,
      usage: {},
      durationMs: Date.now() - startedAt,
      status: aiError.type === "aborted" ? "aborted" : aiError.type === "timeout" ? "timeout" : "error",
      retryCount: 0,
      errorType: aiError.type,
      errorMessageSanitized: aiError.message,
    });
    throw new Error(`协商失败：${aiError.message}`);
  }
}
