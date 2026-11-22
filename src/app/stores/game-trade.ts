import { type Ref, type ComputedRef } from "vue";
import type { GameEvent, CharacterState, NarrativeEntry } from "@/types";
import type { GameRuntime } from "@/modules/engine/turn-pipeline";
import type { AiConfig } from "@/types/ai";
import type { TradeDeal, TradeOffer, TradeWant } from "@/modules/ai/trade-service";
import { negotiateTrade as negotiateTradeWithAi, normalizeTradeDeal } from "@/modules/ai/trade-service";
import { resolveAiConfigForWorld } from "@/modules/ai/ai-config-resolver";
import type { RuntimeFailureIssue } from "@/modules/memory/error-correction-service";
import { fnv1a32Hex } from "@/utils/hash";
import { stableStringify } from "@/utils/stable-stringify";

export interface GameTradeContext {
  player: Ref<CharacterState | null>;
  inCombat: ComputedRef<boolean>;
  submitting: Ref<boolean>;
  lastError: Ref<string | null>;
  lastAction: Ref<{ type: string; parameters: Record<string, unknown>; targetIds: string[] } | null>;
  getRuntime: () => GameRuntime | null;
  getAiConfig: () => AiConfig | null;
  getSessionSignal: () => AbortSignal;
  applySnapshot: () => void;
  nextTurnId: () => string;
  generateNarration: (events: GameEvent[], turnId: string) => Promise<NarrativeEntry>;
  correctRuntimeFailures: (
    turnId: string | undefined,
    issues: RuntimeFailureIssue[],
  ) => Promise<void>;
}

export function useGameTrade(ctx: GameTradeContext) {
  function actionIdOf(turnId: string, actionType: string, parameters: Record<string, unknown>, targetIds: string[]): string {
    return `${turnId}:${actionType}:${fnv1a32Hex(stableStringify({ parameters, targetIds }))}`;
  }

  /** 协商交易：AI 按世界观与 NPC 人格给出接受/还价/拒绝，以及条款（未成交不改变状态） */
  async function negotiateTrade(
    npcId: string,
    want: TradeWant,
    offer: TradeOffer,
  ): Promise<{ ok: boolean; deal?: TradeDeal; dropped?: string[]; error?: string }> {
    const runtime = ctx.getRuntime();
    if (!runtime || !ctx.player.value) return { ok: false, error: "游戏尚未就绪" };
    if (ctx.inCombat.value) return { ok: false, error: "战斗中无法协商交易" };

    const signal = ctx.getSessionSignal();
    const config = ctx.getAiConfig() ?? (await resolveAiConfigForWorld(runtime.worldId));
    if (signal.aborted) return { ok: false, error: "游戏会话已切换" };
    if (!config) {
      if (!runtime.getState().world.godMode?.enabled) {
        return { ok: false, error: "未配置 AI：协商交易需要 AI 扮演 NPC（可先离线用「交易」按钮）" };
      }
      if (!want.itemId && !want.characterId) {
        return { ok: false, error: "离线时请先选择已有物品或人物；可在 God 模式中新建设定。" };
      }
      const result = normalizeTradeDeal({}, runtime.getState(), want, offer, npcId);
      return { ok: true, deal: result.deal, dropped: result.dropped };
    }
    try {
      const result = await negotiateTradeWithAi({ state: runtime.getState(), npcId, want, offer, config, signal });
      if (signal.aborted) return { ok: false, error: "游戏会话已切换" };
      return { ok: true, deal: result.deal, dropped: result.dropped };
    } catch (e) {
      if (signal.aborted) return { ok: false, error: "游戏会话已切换" };
      await ctx.correctRuntimeFailures(undefined, [
        { scope: "game", channel: "trade-generation", summary: (e as Error).message },
      ]);
      return { ok: false, error: (e as Error).message };
    }
  }

  /**
   * 接受协商结果：所有条款经同一次行动原子提交，然后生成叙事。
   * 因此 AI 只提供「建议」，真正的物权转移仍由引擎校验。
   */
  async function acceptTradeDeal(
    npcId: string,
    deal: TradeDeal,
  ): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    const runtime = ctx.getRuntime();
    if (!runtime || !ctx.player.value) return { ok: false, error: "游戏尚未就绪" };
    if (ctx.inCombat.value) return { ok: false, error: "战斗中无法成交交易" };
    if (deal.decision === "refuse") return { ok: false, error: "这笔交易已被拒绝" };
    if (ctx.submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };

    const turnId = ctx.nextTurnId();
    ctx.submitting.value = true;
    try {
      const parameters = {
        terms: deal.terms,
        ...(deal.promise ? { promise: deal.promise } : {}),
        ...(deal.itemDraft ? { itemDraft: deal.itemDraft } : {}),
        ...(deal.characterDraft ? { characterDraft: deal.characterDraft } : {}),
      };
      const result = await runtime.submit({
        type: "negotiated_trade",
        actorId: ctx.player.value.id,
        targetIds: [npcId],
        parameters,
        turnId,
        actionId: actionIdOf(turnId, "negotiated_trade", parameters, [npcId]),
      });
      if (ctx.getRuntime() !== runtime) return { ok: true, events: result.events.map((event) => event.type) };
      ctx.applySnapshot();
      ctx.lastAction.value = { type: "negotiated_trade", parameters, targetIds: [npcId] };
      try {
        await ctx.generateNarration(result.events, turnId);
      } catch (error) {
        // 交易已提交，叙事失败不能向调用方报告成交失败并诱发重复交易。
        if (ctx.getRuntime() === runtime) ctx.lastError.value = `交易已成交，但叙事生成失败：${(error as Error).message}`;
      }
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = (e as Error).message;
      if (ctx.getRuntime() === runtime) {
        ctx.lastError.value = message;
        await ctx.correctRuntimeFailures(turnId, [
          { scope: "game", channel: "event-landing", summary: message },
        ]);
      }
      return { ok: false, error: message };
    } finally {
      if (ctx.getRuntime() === runtime) ctx.submitting.value = false;
    }
  }

  return {
    negotiateTrade,
    acceptTradeDeal,
  };
}

