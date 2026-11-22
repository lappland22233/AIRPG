import { computed, ref, type Ref } from "vue";
import type { CharacterState, GameEvent, NarrativeEntry } from "@/types";
import type { CombatState } from "@/modules/engine/combat-engine";
import type { CombatActionKind } from "@/modules/engine/combat-turn";
import type { StartCombatOptions, GameRuntime } from "@/modules/engine/turn-pipeline";
import type { RuntimeFailureIssue } from "@/modules/memory/error-correction-service";

export interface GameCombatContext {
  player: Ref<CharacterState | null>;
  characters: Ref<CharacterState[]>;
  submitting: Ref<boolean>;
  lastAction: Ref<{ type: string; parameters: Record<string, unknown>; targetIds: string[] } | null>;
  lastError: Ref<string | null>;
  getRuntime: () => GameRuntime | null;
  applySnapshot: () => void;
  generateNarration: (events: GameEvent[], turnId: string, options?: { landProposals?: boolean }) => Promise<NarrativeEntry>;
  correctRuntimeFailures: (
    turnId: string | undefined,
    issues: RuntimeFailureIssue[],
  ) => Promise<void>;
}

export function useGameCombat(ctx: GameCombatContext) {
  /** 当前战斗会话（运行时状态，非事件；结束状态由 COMBAT_ENDED 事件对齐） */
  const combat = ref<CombatState | null>(null);

  /** 是否处于进行中的战斗 */
  const inCombat = computed(() => combat.value?.status === "active");

  /** 当前行动者（战斗未开始时为 null） */
  const combatActor = computed(() => {
    const session = combat.value;
    if (!session) return null;
    const id = session.turnOrder[session.currentIndex];
    return ctx.characters.value.find((c) => c.id === id) ?? null;
  });

  /** 战斗行动顺序（含阵营、HP、是否当前行动者） */
  const combatOrder = computed(() => {
    const session = combat.value;
    if (!session) return [];
    return session.turnOrder.map((id) => {
      const character = ctx.characters.value.find((c) => c.id === id);
      const participant = session.participants.find((p) => p.characterId === id);
      return {
        id,
        name: character?.name ?? id,
        side: participant?.side ?? "enemy",
        hp: character?.hp ?? 0,
        maxHp: character?.maxHp ?? 0,
        dead: !character?.alive || character.hp <= 0 || character.actionState === "incapacitated",
        current: session.turnOrder[session.currentIndex] === id,
        guarding: participant?.guarding === true,
        actionPoints: participant?.actionPoints ?? 1,
      };
    });
  });

  /** 可攻击的敌人（存活） */
  const combatEnemies = computed(() => {
    const session = combat.value;
    if (!session) return [];
    return session.participants
      .filter((p) => p.side === "enemy")
      .map((p) => ctx.characters.value.find((c) => c.id === p.characterId))
      .filter((c): c is CharacterState => !!c && c.alive && c.hp > 0 && c.actionState !== "incapacitated");
  });

  /** 进入回合制战斗（同地点的存活队友自动参战）；开战本身也走一次叙事 */
  async function startCombatAction(enemyIds: string[], options: StartCombatOptions = {}): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    const runtime = ctx.getRuntime();
    if (!runtime || !ctx.player.value) return { ok: false, error: "游戏尚未就绪" };
    if (ctx.submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    ctx.submitting.value = true;
    try {
      const result = await runtime.startCombat(enemyIds, options);
      if (ctx.getRuntime() !== runtime) return { ok: true, events: result.events.map((event) => event.type) };
      ctx.applySnapshot();
      ctx.lastAction.value = { type: "start_combat", targetIds: [...enemyIds], parameters: { ...options } };
      try {
        await ctx.generateNarration(result.events, result.events[0]?.turnId ?? "combat-start", { landProposals: false });
      } catch (error) {
        // 开战已提交；叙事失败不能阻止界面进入战斗或诱发重复开战。
        if (ctx.getRuntime() === runtime) ctx.lastError.value = `战斗已开始，但叙事生成失败：${(error as Error).message}`;
      }
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = (e as Error).message;
      if (ctx.getRuntime() === runtime) {
        ctx.lastError.value = message;
        await ctx.correctRuntimeFailures(undefined, [{ scope: "game", channel: "action-validation", summary: message }]);
      }
      return { ok: false, error: message };
    } finally {
      if (ctx.getRuntime() === runtime) ctx.submitting.value = false;
    }
  }

  /**
   * 回合制战斗行动：玩家指令 → 引擎结算「玩家行动 + 后续自动回合」→ 叙事。
   * 引擎保证只有当前行动者能动手；UI 只在那时允许点击。
   */
  async function combatAct(
    kind: CombatActionKind,
    payload: { targetId?: string; skillId?: string; itemId?: string } = {},
  ): Promise<{ ok: boolean; error?: string; events?: string[] }> {
    const runtime = ctx.getRuntime();
    if (!runtime || !ctx.player.value) return { ok: false, error: "游戏尚未就绪" };
    if (ctx.submitting.value) return { ok: false, error: "上一行动仍在结算中，请稍候" };
    ctx.submitting.value = true;
    try {
      const result = await runtime.combatAct({
        actorId: ctx.player.value.id,
        kind,
        ...payload,
        expectedSequence: combat.value?.commandSequence ?? 0,
      });
      if (ctx.getRuntime() !== runtime) return { ok: true, events: result.events.map((event) => event.type) };
      ctx.applySnapshot();
      ctx.lastAction.value = { type: "combat_action", targetIds: payload.targetId ? [payload.targetId] : [], parameters: { kind, ...payload } };
      try {
        await ctx.generateNarration(result.events, result.events[0]?.turnId ?? "combat", { landProposals: false });
      } catch (error) {
        // 战斗指令已提交，提示叙事失败但保留成功结果和当前回合。
        if (ctx.getRuntime() === runtime) ctx.lastError.value = `战斗行动已结算，但叙事生成失败：${(error as Error).message}`;
      }
      return { ok: true, events: result.events.map((e) => e.type) };
    } catch (e) {
      const message = (e as Error).message;
      if (ctx.getRuntime() === runtime) {
        ctx.lastError.value = message;
        await ctx.correctRuntimeFailures(undefined, [{ scope: "game", channel: "action-validation", summary: message }]);
      }
      return { ok: false, error: message };
    } finally {
      if (ctx.getRuntime() === runtime) ctx.submitting.value = false;
    }
  }

  return {
    combat,
    inCombat,
    combatActor,
    combatOrder,
    combatEnemies,
    startCombatAction,
    combatAct,
  };
}

