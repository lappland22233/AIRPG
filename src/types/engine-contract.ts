/**
 * 引擎对外部系统（AI、UI Store、God 模式、插件等）公开的轻量契约定义
 * 消除高层模块与引擎具体实现类的深层耦合
 */

import type { CharacterState, ItemInstance, LocationRuntime } from "./character";
import type { GameAction, GameEvent, ProposedEvent } from "./events";
import type { WorldDefinition } from "./world";
import type { QuestState } from "./quests";

/** 只读权威游戏状态视图 */
export interface ReadOnlyGameState {
  readonly worldId: string;
  readonly timelineId: string;
  readonly turnCount: number;
  readonly worldTime: number;
  readonly world: Readonly<WorldDefinition>;
  readonly characters: ReadonlyMap<string, CharacterState>;
  readonly locations: ReadonlyMap<string, LocationRuntime>;
  readonly quests: ReadonlyMap<string, QuestState>;
  readonly items: ReadonlyMap<string, ItemInstance>;
  readonly party: readonly string[];
  readonly endingId: string | null;
}

/** 提议事件校验结果契约 */
export interface ProposalVerificationResult {
  ok: boolean;
  reason?: string;
  event?: ProposedEvent;
}

/** 事务提交结果契约 */
export interface TurnExecutionResult {
  actionId: string;
  success: boolean;
  events: GameEvent[];
  error?: string;
}

/** 回合管道外部调用契约 */
export interface TurnPipelineContract {
  submitAction(action: GameAction): Promise<TurnExecutionResult>;
  submitDirectEvents(events: ProposedEvent[]): Promise<TurnExecutionResult>;
}
