/**
 * 回合制战斗的行动计划器（纯函数）。
 *
 * 规则（RPG 常见回合制，尽量少而明确）：
 * 1. 行动顺序 = 速度（agility）降序，每人每轮行动一次；一轮结束回合数 +1；
 * 2. 只有轮到的人能行动，行动者可以是玩家、队友（自动）或敌人（自动）；
 * 3. 玩家行动后，自动依次结算队友与敌人的行动，直到轮回玩家或战斗结束；
 * 4. 行动：攻击（可带技能）/ 防御（本回合受伤减半）/ 使用物品（消耗回合）/ 撤退；
 * 5. 死亡者跳过；防御姿态在「自己下次行动开始时」解除；
 * 6. 结束判定复用 `checkCombatEnd`（阵营全灭）；撤退直接结束（outcome = fled）。
 *
 * 本文件不改 `combat` 会话、不改权威状态：只在内部克隆状态上试算，
 * 返回「要提交的事件 + 会话应如何推进」，由 runtime 在提交成功后写回会话。
 */

import type { ProposedEvent, RandomSource, SkillDefinition } from "@/types";
import type { CharacterState } from "@/types/character";
import type { GameState } from "./game-state";
import { applyEvents, cloneGameState } from "./game-state";
import { uuid } from "@/db/uuid";
import {
  checkCombatEnd,
  GUARD_DAMAGE_MULTIPLIER,
  resolveAttack,
  type CombatRollRecord,
  type CombatState,
} from "./combat-engine";
import { buildUseItemEvents } from "./inventory-engine";

export type CombatActionKind = "attack" | "defend" | "item" | "flee";

export interface CombatActionInput {
  /** 行动者：必须是当前回合行动者 */
  actorId: string;
  kind: CombatActionKind;
  /** attack：目标；item：目标可选（目前物品只作用于自己） */
  targetId?: string;
  /** attack：可选技能 */
  skillId?: string;
  /** item：物品 id */
  itemId?: string;
}

export interface CombatTurnPlan {
  events: ProposedEvent[];
  /** 战斗结束状态（null = 继续） */
  outcome: CombatState["status"] | null;
  /** 结算后应停在哪个行动者（索引） */
  turnIndex: number;
  /** 结算后的回合数 */
  round: number;
  /** 结算后的防御姿态（角色 id → 是否防御） */
  guarding: Record<string, boolean>;
}

const ACTION_LABEL: Record<CombatActionKind, string> = {
  attack: "攻击",
  defend: "防御",
  item: "使用物品",
  flee: "撤退",
};

function actionEvent(
  combat: CombatState,
  round: number,
  actorId: string,
  kind: CombatActionKind,
  extra: { targetId?: string; detail?: string } = {},
): ProposedEvent {
  // 可选字段只在有值时出现：schema 里 targetId 声明为字符串，传 undefined 会被判为类型不符
  const payload: Record<string, unknown> = {
    combatId: combat.id,
    round,
    actorId,
    action: kind,
    detail: extra.detail ?? ACTION_LABEL[kind],
  };
  if (extra.targetId) payload.targetId = extra.targetId;
  return {
    type: "COMBAT_ACTION_TAKEN",
    actorId,
    targetIds: extra.targetId ? [extra.targetId] : [],
    payload,
    reason: `${ACTION_LABEL[kind]}（第 ${round} 回合）`,
    importance: "C",
  };
}

/** 把 ProposedEvent 包成可归约的 GameEvent（仅用于内部试算，不落库） */
function toInternalEvent(state: GameState, proposed: ProposedEvent, turnId: string): Parameters<typeof applyEvents>[1][number] {
  return {
    id: uuid(),
    timelineId: state.timelineId,
    turnId,
    seq: 0,
    type: proposed.type,
    actorId: proposed.actorId,
    targetIds: proposed.targetIds ?? [],
    payload: proposed.payload,
    occurredAt: state.worldTime,
    sourceActionId: "combat-internal",
    rulesetVersion: state.rulesetVersion,
    importance: proposed.importance,
  };
}

function hpRatio(character: CharacterState | undefined): number {
  if (!character) return 0;
  return character.hp / Math.max(1, character.maxHp);
}

/** 自动行动的目标选择：对手中血量比例最低者（确定性） */
function pickTarget(state: GameState, combat: CombatState, actorId: string): string | undefined {
  const self = combat.participants.find((p) => p.characterId === actorId);
  if (!self) return undefined;
  const foes = combat.participants
    .filter((p) => p.side !== self.side)
    .filter((p) => state.characters.get(p.characterId)?.alive)
    .sort((a, b) => hpRatio(state.characters.get(a.characterId)) - hpRatio(state.characters.get(b.characterId)));
  return foes[0]?.characterId;
}

export function planCombatTurn(
  state: GameState,
  combat: CombatState,
  input: CombatActionInput,
  random: RandomSource,
  rolls: CombatRollRecord[],
  skillOf: (skillId: string | undefined) => SkillDefinition | undefined,
  stopAtActorId = input.actorId,
): CombatTurnPlan {
  const draft = cloneGameState(state);
  const events: ProposedEvent[] = [];
  const guarding: Record<string, boolean> = {};
  for (const p of combat.participants) guarding[p.characterId] = p.guarding === true;

  let round = combat.round;
  let index = combat.currentIndex;
  let outcome: CombatState["status"] | null = null;

  const record = (proposed: ProposedEvent[], turnId: string): void => {
    events.push(...proposed);
    applyEvents(draft, proposed.map((p) => toInternalEvent(draft, p, turnId)));
  };
  const alive = (id: string): boolean => draft.characters.get(id)?.alive === true;
  const damageMultiplierFor = (targetId: string): number =>
    guarding[targetId] ? GUARD_DAMAGE_MULTIPLIER : 1;

  /** 结算一个行动者的行动；返回是否结束战斗 */
  const act = (actorId: string, kind: CombatActionKind, extra: { targetId?: string; skillId?: string; itemId?: string }): void => {
    const turnId = `combat-r${round}`;
    const actor = draft.characters.get(actorId);
    if (!actor?.alive) return;
    // 自己回合开始时解除防御（防御只保护「到下次自己行动前」这段时间）
    guarding[actorId] = false;

    if (kind === "flee") {
      if (!state.world.ruleset.combat.allowRetreat) throw new Error("当前世界规则不允许撤退");
      record([actionEvent(combat, round, actorId, "flee")], turnId);
      const end = checkCombatEnd(draft, combat);
      // 撤退直接结束（不判定胜负）
      outcome = "fled";
      record(
        [
          {
            type: "COMBAT_ENDED",
            payload: {
              combatId: combat.id,
              outcome,
              round,
              survivors: combat.participants.filter((p) => alive(p.characterId)).map((p) => p.characterId),
            },
            reason: "撤退脱离战斗",
            importance: "A",
          },
        ],
        turnId,
      );
      void end;
      return;
    }

    if (kind === "defend") {
      guarding[actorId] = true;
      record([actionEvent(combat, round, actorId, "defend")], turnId);
      return;
    }

    if (kind === "item") {
      if (!extra.itemId) throw new Error("使用物品需要指定 itemId");
      record(
        [
          actionEvent(combat, round, actorId, "item", { detail: `使用 ${extra.itemId}` }),
          ...buildUseItemEvents(draft, actorId, extra.itemId, 1),
        ],
        turnId,
      );
      const end = checkCombatEnd(draft, combat);
      if (end.outcome) {
        outcome = end.outcome;
        record(end.events, turnId);
      }
      return;
    }

    // attack
    const targetId = extra.targetId ?? pickTarget(draft, combat, actorId);
    if (!targetId) throw new Error("没有可攻击的目标");
    if (!alive(targetId)) throw new Error("目标已倒下，请选择其它目标");
    const self = combat.participants.find((p) => p.characterId === actorId);
    const target = combat.participants.find((p) => p.characterId === targetId);
    if (!self || !target || self.side === target.side) throw new Error("只能攻击本场战斗中的敌方目标");
    // 技能完整结算尚未实现，拒绝以普通攻击夹带技能倍率绕过资源消耗。
    if (extra.skillId) throw new Error("技能尚未接入战斗结算，请使用普通攻击");
    record(
      [
        actionEvent(combat, round, actorId, "attack", { targetId }),
        ...resolveAttack(draft, actorId, targetId, skillOf(extra.skillId), random, rolls, {
          damageMultiplier: damageMultiplierFor(targetId),
        }),
      ],
      turnId,
    );
    const end = checkCombatEnd(draft, combat);
    if (end.outcome) {
      outcome = end.outcome;
      record(end.events, turnId);
    }
  };

  // 1) 当前行动者的行动
  act(input.actorId, input.kind, input);

  // 2) 自动回合：依次推进，直到轮回当前行动者或战斗结束
  const total = combat.turnOrder.length;
  let guardLimit = total * 4; // 防御性上限：避免死循环（最多结算 4 轮）
  while (!outcome && guardLimit > 0) {
    guardLimit -= 1;
    // 推进到下一个存活者
    let steps = 0;
    do {
      index = (index + 1) % total;
      if (index === 0) round += 1;
      steps += 1;
    } while (!alive(combat.turnOrder[index]) && steps <= total);
    const nextId = combat.turnOrder[index];
    if (nextId === stopAtActorId) {
      // 轮回到玩家：玩家的回合已开始，防御姿态到此解除（防御只保护到自己的下一个回合）
      guarding[nextId] = false;
      break;
    }
    if (!alive(nextId)) break;
    act(nextId, "attack", { targetId: pickTarget(draft, combat, nextId) });
  }

  return { events, outcome, turnIndex: index, round, guarding };
}
