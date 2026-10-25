/**
 * 重复检测器（第一版：轻量文本归一化 + n-gram + 关键词重叠）。
 * 定位：质量控制信号——不把常见词重复误判为整段剧情重复。
 */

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

export interface DetectorOptions {
  /** 近重复阈值（0-1） */
  nearDuplicateThreshold?: number;
  /** 检查的最近回合数 */
  windowSize?: number;
  /** 连续无状态变化回合数阈值（停滞） */
  stagnationThreshold?: number;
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
    // 6. 剧情事件重复（相同事件类型组合）
    if (
      current.eventTypes.length > 0 &&
      current.eventTypes.length === past.eventTypes.length &&
      current.eventTypes.every((t, i) => t === past.eventTypes[i])
    ) {
      findings.push({
        kind: "plot_repeat",
        similarity: 0.7,
        detail: `事件组合与第 ${past.turnId} 回合相同：${current.eventTypes.join("+")}`,
        againstTurnId: past.turnId,
      });
    }
  }

  // 7. 无实质进展（连续多轮无状态变化事件）
  const statefulTypes = new Set([
    "PLAYER_MOVED", "ITEM_ACQUIRED", "ITEM_REMOVED", "GOLD_CHANGED", "DAMAGE_APPLIED", "CHARACTER_DIED",
    "QUEST_ACCEPTED", "QUEST_STAGE_CHANGED", "QUEST_COMPLETED", "QUEST_FAILED", "RELATION_CHANGED",
    "FACTION_REPUTATION_CHANGED", "NPC_LEARNED_FACT", "PROMISE_MADE", "LEVEL_UP",
    "NPC_MOVED", "COMPANION_RECRUITED", "COMPANION_DISMISSED", "ITEM_CONSUMED",
  ]);
  let stagnant = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const hasStateChange = history[i].eventTypes.some((t) => statefulTypes.has(t));
    if (hasStateChange) break;
    stagnant += 1;
  }
  const currentHasStateChange = current.eventTypes.some((t) => statefulTypes.has(t));
  if (!currentHasStateChange) stagnant += 1;
  if (stagnant >= stagnationLimit) {
    findings.push({
      kind: "no_progress",
      similarity: 0.9,
      detail: `连续 ${stagnant} 回合没有状态变化（疑似剧情停滞）`,
    });
  }

  // 综合重复度（取最高相似度，加权累加封顶 1）
  const overall = Math.min(1, findings.reduce((max, f) => Math.max(max, f.similarity), 0));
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
  for (const finding of report.findings.slice(0, 5)) {
    lines.push(`- ${finding.detail}`);
  }
  lines.push("要求：改变信息呈现方式与句式，不得重复相同开场；不新增无关事件；不改变任何已确立事实。");
  return lines.join("\n");
}
