/**
 * 叙事导演：每轮生成前计算叙事状态，决定本轮叙事重点与模式。
 * 不机械轮换模板；连续使用相同结构时优先改变信息呈现方式/行动结果/推进方向。
 */

import type { NarrativeSample } from "./repetition-detector";
import type { GameState } from "@/modules/engine/game-state";
import { findPlayer } from "@/modules/engine/state-utils";

export type NarrativeMode =
  | "dialogue"      // 对话驱动
  | "action"        // 行动驱动
  | "exploration"   // 探索与发现
  | "combat"        // 战斗与危机
  | "investigation" // 推理与调查
  | "emotion"       // 情绪与关系
  | "atmosphere"    // 环境氛围
  | "planning"      // 计划与策略
  | "consequence"   // 后果与反思
  | "fast_forward"  // 快速推进
  | "free";         // 自由叙事

export interface NarrativeState {
  sceneType: string;
  mainConflict: string | null;
  characterGoals: string[];
  recentEvents: string[];
  emotionalIntensity: number; // 0-1
  pacing: "slow" | "balanced" | "fast";
  recentModes: NarrativeMode[];
  recentOpenings: string[];
  unresolvedQuestions: string[];
}

export interface DirectionDecision {
  mode: NarrativeMode;
  /** 给 Prompt 的导演指令 */
  directive: string;
  /** 决策理由（调试可见） */
  reason: string;
}

const MODE_LABELS: Record<NarrativeMode, string> = {
  dialogue: "对话驱动",
  action: "行动驱动",
  exploration: "探索与发现",
  combat: "战斗与危机",
  investigation: "推理与调查",
  emotion: "情绪与关系",
  atmosphere: "环境氛围",
  planning: "计划与策略",
  consequence: "后果与反思",
  fast_forward: "快速推进",
  free: "自由叙事",
};

/** 计算当前叙事状态 */
export function computeNarrativeState(
  state: GameState,
  recentSamples: NarrativeSample[],
  action: { type: string; parameters: Record<string, unknown> },
): NarrativeState {
  const player = findPlayer(state);
  const npcsHere = [...state.characters.values()].filter((c) => c.kind === "npc" && c.locationId === player?.locationId && c.alive);
  const activeQuests = [...state.quests.values()].filter((q) => q.status === "active");
  const inCombat = action.type === "attack" || action.type === "flee_combat";

  let sceneType = "calm";
  if (inCombat) sceneType = "combat";
  else if (npcsHere.length > 0) sceneType = "social";
  else if (action.type === "move") sceneType = "travel";
  else if (action.type === "investigate") sceneType = "mystery";

  const recentEvents = recentSamples.flatMap((s) => s.eventTypes).slice(-6);
  const emotionalIntensity = inCombat ? 0.9 : npcsHere.length > 1 ? 0.5 : 0.2;

  return {
    sceneType,
    mainConflict: activeQuests[0]?.title ?? null,
    characterGoals: activeQuests.map((q) => q.title),
    recentEvents,
    emotionalIntensity,
    pacing: state.world.narrativeConfig.pacing,
    recentModes: [],
    recentOpenings: recentSamples.map((s) => s.narration.slice(0, 8)),
    unresolvedQuestions: activeQuests.flatMap((q) =>
      q.objectives.filter((o) => !o.completed).map((o) => o.description),
    ),
  };
}

/** 决定本轮叙事模式与导演指令 */
export function decideDirection(
  narrativeState: NarrativeState,
  action: { type: string; parameters: Record<string, unknown> },
  history: NarrativeSample[],
): DirectionDecision {
  const lastSample = history[history.length - 1];
  const recentModes: NarrativeMode[] = [];
  // 从历史推导最近使用的模式（简化：按场景类型映射）
  for (const sample of history.slice(-3)) {
    if (sample.eventTypes.includes("DAMAGE_APPLIED")) recentModes.push("combat");
    else if (sample.eventTypes.includes("CHARACTER_TALKED")) recentModes.push("dialogue");
    else if (sample.eventTypes.includes("PLAYER_MOVED")) recentModes.push("exploration");
  }

  let mode: NarrativeMode;
  let reason: string;

  switch (action.type) {
    case "attack":
    case "flee_combat":
      mode = "combat";
      reason = "战斗行动";
      break;
    case "talk":
      mode = narrativeState.emotionalIntensity > 0.6 ? "emotion" : "dialogue";
      reason = npcMode(narrativeState, recentModes);
      break;
    case "move":
      mode = recentModes.filter((m) => m === "exploration").length >= 2 ? "atmosphere" : "exploration";
      reason = "移动行动；连续探索后转为氛围呈现";
      break;
    case "investigate":
      mode = "investigation";
      reason = "调查行动";
      break;
    case "rest":
      mode = "consequence";
      reason = "休息行动：适合反思与后果呈现";
      break;
    case "accept_quest":
      mode = "planning";
      reason = "接受任务：目标与计划呈现";
      break;
    default:
      mode = "free";
      reason = "默认自由叙事";
  }

  // 反模板：连续相同模式时改变呈现方式
  const lastThree = recentModes.slice(-2);
  const directive = buildDirective(mode, narrativeState, lastThree, lastSample);
  return { mode, directive, reason: `${reason}（模式：${MODE_LABELS[mode]}）` };
}

function npcMode(narrativeState: NarrativeState, recentModes: NarrativeMode[]): string {
  if (recentModes.filter((m) => m === "dialogue").length >= 2) {
    return "交谈行动；近期对话密集，改用动作与微表情呈现";
  }
  return "交谈行动";
}

function buildDirective(mode: NarrativeMode, state: NarrativeState, lastThree: NarrativeMode[], lastSample?: NarrativeSample): string {
  const parts: string[] = [`【叙事模式】${MODE_LABELS[mode]}`];
  if (state.mainConflict) parts.push(`【当前冲突】${state.mainConflict}`);
  if (state.unresolvedQuestions.length > 0) {
    parts.push(`【未解决问题】${state.unresolvedQuestions.slice(0, 3).join("；")}`);
  }
  // 反模板指令
  if (lastThree.length >= 2 && lastThree.every((m) => m === mode)) {
    parts.push("【反模板】连续使用相同叙事结构：改变信息呈现方式（如以动作/物体/对话代替直接描写），不得重复相同开场句式。");
  }
  if (lastSample && lastSample.narration.length > 0) {
    parts.push("【反模板】不得以上一轮相同的句式、感官描写或结构开头。");
  }
  parts.push("【要求】有新信息或状态变化时才推进剧情；没有时不强行制造转折。");
  return parts.join("\n");
}
