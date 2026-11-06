/**
 * 重复检测器（第一版：轻量文本归一化 + n-gram + 关键词重叠）。
 * 定位：质量控制信号——不把常见词重复误判为整段剧情重复。
 */

import { hasStatefulEvent } from "./shared/stateful-events";

export interface NarrativeSample {
  turnId: string;
  narration: string;
  /** 本轮发生的事件类型（无状态变化的回合可识别停滞） */
  eventTypes: string[];
  npcActions?: string[];
  sceneTitle?: string;
  playerMessage?: string;
  targetCharacterIds?: string[];
  dialogue?: Array<{ characterId: string; text: string }>;
}

export interface RepetitionFinding {
  kind:
    | "identical_text"
    | "near_duplicate"
    | "opening_repeat"
    | "environment_repeat"
    | "npc_behavior_repeat"
    | "plot_repeat"
    | "no_progress";
  similarity: number;
  detail: string;
  /** 对比对象（回合 ID） */
  againstTurnId?: string;
}

export interface RepetitionReport {
  overall: number; // 0-1 重复度
  findings: RepetitionFinding[];
  /** 是否建议质量重试 */
  needsRetry: boolean;
}

/** 文本归一化：去空白/标点，统一大小写 */
export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .trim();
}

/** n-gram 集合（n=2 字） */
export function ngrams(text: string, n = 2): Set<string> {
  const normalized = normalizeText(text);
  const grams = new Set<string>();
  for (let i = 0; i <= normalized.length - n; i++) {
    grams.add(normalized.slice(i, i + n));
  }
  return grams;
}

/** Jaccard 相似度 */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const item of a) if (b.has(item)) intersection += 1;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** 提取开场句式（前 6 个字符的归一化形式——覆盖常见开场套话长度） */
export function openingPattern(text: string): string {
  return normalizeText(text).slice(0, 6);
}

/** 环境描写关键词（用于环境重复检测） */
const ENV_KEYWORDS = ["雾", "风", "光", "影", "气味", "声音", "潮湿", "寒冷", "炎热", "寂静", "夜空", "黄昏", "清晨"];

/** 台词样本的归一化截断长度（口头禅/复读检测只需前缀，避免整段文本进 key） */
const NPC_LINE_KEY_LENGTH = 24;

/**
 * NPC 行为样本编码：`角色ID:归一化动作`。
 *
 * npc_behavior_repeat 依赖字符串精确匹配，因此**当前回合样本（ai-service）与历史样本
 * （store 回灌的 narrativeHistory）必须使用同一编码**，否则检测等于死代码。
 * 动作侧（NPC 决策事件类型）与台词侧（归一化前缀）共用此编码。
 */
export function npcActionKey(characterId: string, action: string, maxLength = NPC_LINE_KEY_LENGTH): string {
  const normalized = normalizeText(action).slice(0, Math.max(1, maxLength));
  if (!characterId || !normalized) return "";
  return `${characterId}:${normalized}`;
}

/** 本轮 NPC 行为样本采集入参 */
export interface NpcActionSource {
  /** 对白通道的台词（按角色归因） */
  dialogue?: Array<{ characterId?: string; text?: string }> | null;
  /** NPC 自主决策产生的事件（actorId 为 NPC 时计为该角色的行为） */
  npcEvents?: Array<{ actorId?: string; type?: string }> | null;
  /** 已知 NPC 的 id 集合；给出时用于过滤 actorId 非 NPC 的事件（如玩家） */
  npcIds?: ReadonlySet<string> | null;
  /** 台词最小长度（过短的口头语不构成行为样本，默认 6） */
  minLineLength?: number;
}

/**
 * 从对白 lines 与 NPC 决策事件回填 `{characterId, action}` 样本，
 * 使 npc_behavior_repeat 检测在 Agent 运行时真正生效（#23 接线）。
 * 返回值已去重、剔除空 key，顺序确定（先事件后台白）。
 */
export function collectNpcActions(source: NpcActionSource): string[] {
  const minLineLength = source.minLineLength ?? 6;
  const keys: string[] = [];
  for (const event of source.npcEvents ?? []) {
    const actorId = event.actorId;
    if (!actorId || !event.type) continue;
    if (source.npcIds && !source.npcIds.has(actorId)) continue;
    const key = npcActionKey(actorId, event.type);
    if (key) keys.push(key);
  }
  for (const line of source.dialogue ?? []) {
    const text = line.text ?? "";
    if (!line.characterId || text.trim().length < minLineLength) continue;
    const key = npcActionKey(line.characterId, text);
    if (key) keys.push(key);
  }
  return [...new Set(keys)];
}

export interface DetectorOptions {
  /** 近重复阈值（0-1） */
  nearDuplicateThreshold?: number;
  /** 检查的最近回合数 */
  windowSize?: number;
  /** 连续无状态变化回合数阈值（停滞） */
  stagnationThreshold?: number;
  /** 判定剧情重复所需的连续相同事件组合回合数（含当前回合，默认 3） */
  plotRepeatRuns?: number;
}

export function detectRepetition(
  current: NarrativeSample,
  history: NarrativeSample[],
  options: DetectorOptions = {},
): RepetitionReport {
  const threshold = options.nearDuplicateThreshold ?? 0.72;
  const window = options.windowSize ?? 8;
  const stagnationLimit = options.stagnationThreshold ?? 4;
  const findings: RepetitionFinding[] = [];
  const recent = history.slice(-window);

  const currentNorm = normalizeText(current.narration);
  const currentGrams = ngrams(current.narration);
  const currentOpening = openingPattern(current.narration);

  for (const past of recent) {
    const pastNorm = normalizeText(past.narration);
    // 1. 完全重复
    if (currentNorm.length > 0 && currentNorm === pastNorm) {
      findings.push({ kind: "identical_text", similarity: 1, detail: "与历史叙述完全重复", againstTurnId: past.turnId });
      continue;
    }
    // 2. 近重复（n-gram Jaccard）
    const similarity = jaccard(currentGrams, ngrams(past.narration));
    if (similarity >= threshold) {
      findings.push({
        kind: "near_duplicate",
        similarity,
        detail: `与第 ${past.turnId} 回合叙述高度相似（${(similarity * 100).toFixed(0)}%）`,
        againstTurnId: past.turnId,
      });
    }
    // 3. 开场句式重复
    if (currentOpening.length >= 6 && currentOpening === openingPattern(past.narration)) {
      findings.push({
        kind: "opening_repeat",
        similarity: 1,
        detail: `开场句式与第 ${past.turnId} 回合相同（"${current.narration.slice(0, 10)}…"）`,
        againstTurnId: past.turnId,
      });
    }
    // 4. 环境描写重复（环境关键词重叠度高且都以环境词开头）
    const envOverlap = ENV_KEYWORDS.filter((k) => current.narration.startsWith(k) && past.narration.startsWith(k));
    if (envOverlap.length > 0 && current.narration.startsWith(envOverlap[0]) && past.narration.startsWith(envOverlap[0])) {
      findings.push({
        kind: "environment_repeat",
        similarity: 0.8,
        detail: `连续以"${envOverlap[0]}"开头进行环境描写`,
        againstTurnId: past.turnId,
      });
    }
    // 5. NPC 行为重复
    const npcRepeat = (current.npcActions ?? []).filter((a) => (past.npcActions ?? []).includes(a));
    if (npcRepeat.length > 0) {
      findings.push({
        kind: "npc_behavior_repeat",
        similarity: 0.75,
        detail: `NPC 行为重复：${npcRepeat.join("、")}`,
        againstTurnId: past.turnId,
      });
    }
  }

  // 6. 剧情事件重复：要求“含当前回合在内连续 ≥N 回合（默认 3）事件组合完全相同”，
  // 避免仅相邻两回合巧合相同就误报。
  const plotRepeatRuns = options.plotRepeatRuns ?? 3;
  if (current.eventTypes.length > 0) {
    const sameCombo = (sample: NarrativeSample) =>
      sample.eventTypes.length === current.eventTypes.length &&
      sample.eventTypes.every((t, i) => t === current.eventTypes[i]);
    const runIds: string[] = [];
    for (let i = recent.length - 1; i >= 0; i--) {
      if (!sameCombo(recent[i])) break;
      runIds.unshift(recent[i].turnId);
    }
    const runLength = runIds.length + 1; // + 当前回合
    if (runLength >= plotRepeatRuns) {
      findings.push({
        kind: "plot_repeat",
        similarity: 0.7,
        detail: `连续 ${runLength} 回合事件组合相同：${current.eventTypes.join("+")}（回合 ${runIds.join("、")}）`,
        againstTurnId: runIds[runIds.length - 1],
      });
    }
  }

  // 7. 无实质进展（连续多轮无状态变化事件且无角色对白）
  const isProgressive = (sample: NarrativeSample) =>
    hasStatefulEvent(sample.eventTypes) ||
    Boolean(sample.dialogue && sample.dialogue.length > 0);

  let stagnant = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (isProgressive(history[i])) break;
    stagnant += 1;
  }
  const currentHasStateChange = isProgressive(current);
  if (!currentHasStateChange) stagnant += 1;
  if (stagnant >= stagnationLimit) {
    findings.push({
      kind: "no_progress",
      similarity: 0.9,
      detail: `连续 ${stagnant} 回合没有状态变化（疑似剧情停滞）`,
    });
  }

  // 综合重复度：按 finding 权重加权累加并封顶 1（identical_text 视为满权重）。
  const KIND_WEIGHTS: Record<RepetitionFinding["kind"], number> = {
    identical_text: 1,
    near_duplicate: 1,
    no_progress: 0.6,
    environment_repeat: 0.3,
    npc_behavior_repeat: 0.3,
    opening_repeat: 0.25,
    plot_repeat: 0.35,
  };
  const overall = Math.min(
    1,
    findings.reduce((acc, f) => acc + f.similarity * KIND_WEIGHTS[f.kind], 0),
  );
  return {
    overall,
    findings,
    needsRetry: findings.some((f) => f.similarity >= 0.85) || stagnant >= stagnationLimit,
  };
}

/** 生成给 AI 的结构化反馈（有限重试用） */
export function buildRepetitionFeedback(report: RepetitionReport): string {
  if (report.findings.length === 0 && !report.needsRetry) return "";
  const lines = ["【质量问题】上文存在以下重复/停滞问题，请在保持事实不变的前提下重写："];
  if (report.findings.length === 0) {
    lines.push("- 叙事整体重复度偏高或缺乏实质推进");
  }
  // A3: Sort by similarity descending (most severe first), keep top 3 for focused feedback.
  const sorted = [...report.findings].sort((a, b) => b.similarity - a.similarity).slice(0, 3);
  for (const finding of sorted) {
    if (finding.kind === "opening_repeat") {
      lines.push(`- ${finding.detail}（改法：用动作/物件/感官细节开头，不要用天气或时间）`);
    } else if (finding.kind === "near_duplicate" || finding.kind === "identical_text") {
      lines.push(`- ${finding.detail}（改法：换视角距离或信息切入角度）`);
    } else {
      lines.push(`- ${finding.detail}`);
    }
  }
  lines.push("要求：改变信息呈现方式与句式，不得重复相同开场；不新增无关事件；不改变任何已确立事实。");
  return lines.join("\n");
}
