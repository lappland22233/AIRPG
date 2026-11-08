/**
 * 旁白守卫（2026-10-20 拆分）。
 *
 * 两件事：
 * 1. **清洗**：把模型输出里不该出现在旁白里的东西去掉——markdown/JSON 残片、
 *    引号台词（按说话动词整段剥离）、舞台说明括号、中文 AI 写作高频套话；
 * 2. **复核**：空转、超长、开场重复、句首重复、套话密度。硬问题回退本地草稿，
 *    软问题只作为质量重试的反馈，不整段推翻。
 *
 * 注意：这是启发式，不是审美裁判。宁可少删，不可把有效信息删没。
 */

import { normalizeText } from "./repetition-detector";

/** 高频套话（按长度降序替换，避免短词先吃掉长词）—— 只删套话短语，不整句删除 */
const CLICHES: Array<[RegExp, string]> = [
  [/(仿佛|似乎|好像)在诉说着?[^，。！？]{0,8}/g, ""],
  // 只删套话外壳，保留具体气味/物件（「铁锈味」不该被一起删掉）
  [/空气中(?:仿佛|似乎)?弥漫着/g, ""],
  [/(不禁|不由得)(?:微微一|微微)?(?:一)?(颤|愣|怔|笑|叹|皱)/g, "$2"],
  [/微微(?:一笑|一愣|一颤|点头|皱眉)/g, "点头"],
  [/一丝(?:不易察觉的)?(?:笑意|苦笑|不安|犹豫|寒意)/g, ""],
  [/嘴角(?:微微)?(?:勾起|上扬)(?:一抹|一丝)?(?:弧度|笑意)?/g, "笑了一下"],
  [/眼中(?:闪过|划过)(?:一抹|一丝)?[^，。]{0,6}/g, ""],
  [/心中(?:五味杂陈|百感交集|涌起[^，。]{0,6})/g, ""],
  [/深吸(?:了)?一口气/g, "喘了口气"],
  [/这一切(?:都|似乎|仿佛)?/g, ""],
  [/某种(?:难以言喻|说不清|莫名)的/g, ""],
  [/在这个(?:世界|时代|地方)(?:里)?/g, ""],
  [/命运的(?:齿轮|轮盘)[^，。]{0,6}/g, ""],
  [/[，。]{2,}/g, "。"],
];

/** 再补一层：句式层面的 AI 腔（替换成中性表达或删除） */
const EXTRA_CLICHES: Array<[RegExp, string]> = [
  [/不是([^，。]{1,20})，而是/g, "$1，"],
  [/(与此同时|就在这时|就在此时)[，,]/g, ""],
  [/(然而|不过)[，,]/g, ""],
  [/像是[^，。]{1,16}(?:，)?又像是[^，。]{1,16}/g, "说不清是什么样"],
  [/(仿佛|似乎)(?:在|是)?(?:诉说着?|等待|期待|预示)[^，。]*[，。]/g, ""],
];

/** 舞台说明里的典型神态/心理词（命中则整段括号删除） */
const STAGE_DIRECTION_WORDS =
  /沉默|点头|摇头|皱眉|叹气|苦笑|笑了笑|笑了笑|愣|怔|犹豫|顿了顿|耸肩|摊手|别过脸|抬头|低头|咬了咬|深吸|无奈|尴尬|嘴角|眼中|神色|表情|心想|暗想/;

/** 说话动词（用于识别「某人说：“……”」） */
const SPEECH_VERB =
  "(?:低声|轻声|冷冷地|笑着|苦笑着|喃喃|嘟囔|开口|回答|回应|反问|追问|补充|解释道|说|问|答|道|喊|叫|骂|吼)";

/** 一段话里有多少「引号台词」（清洗后仍残留的按软问题记录） */
const QUOTE_PATTERN = /[“「"][^”」"]{2,200}[”」"]/;

/** 至少这么长才算「有实感」的叙述（不含提议事件时） */
const MIN_SUBSTANTIVE_LENGTH = 90;

/** 剥离「主语 + 说话动词 + 引号台词」整段：旁白不承担台词。
 *  清洗后为空但原文非空时保留原文（降为 soft 问题，不整段丢弃）。 */
function stripQuotedSpeech(text: string): { cleaned: string; keptOriginal: boolean } {
  const pattern = new RegExp(
    `[^。！？\\n]{0,14}${SPEECH_VERB}(?:道|着|说|：|:)?\\s*[“「"]([^”」"]{1,300})[”」"]`,
    "g",
  );
  const cleaned = text.replace(pattern, "");
  // 清洗后为空但原文非空：保留原文，由调用侧降为 soft 问题
  if (!cleaned.trim() && text.trim()) {
    return { cleaned: text, keptOriginal: true };
  }
  return { cleaned, keptOriginal: false };
}

/** 去掉整句只有括号动作的行（如「（他沉默了。）」） */
function stripStageDirectionLines(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (/^[（(][\s\S]*[）)]$/.test(trimmed) && STAGE_DIRECTION_WORDS.test(trimmed)) return "";
      return line;
    })
    .filter((line) => line.trim().length > 0)
    .join("\n");
}

/** 去掉括号内的神态/心理提示（保留「（三天后）」这类事实信息） */
function stripInlineStageDirections(text: string): string {
  return text.replace(/[（(]([^）)]{1,40})[）)]/g, (whole, inner: string) =>
    STAGE_DIRECTION_WORDS.test(inner) ? "" : whole,
  );
}

/** 收拾标点：去重复、去行首空白、避免空句 */
function tidyPunctuation(text: string): string {
  return text
    .replace(/[ \t]+/g, " ")
    .replace(/([，。；：、])\1+/g, "$1")
    .replace(/，。|。，/g, "。")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^[，。；、\s]+/, "")
    .replace(/[，、；\s]+$/, "")
    .trim();
}

/** 清洗旁白（幂等：重复调用不会继续破坏文本） */
export function cleanNarration(text: string): string {
  if (!text) return "";
  let out = text;

  // 1. 代码围栏 / JSON 残片（解析失败或模型多写时的兜底）
  out = out.replace(/```(?:json)?/gi, "");
  out = out.replace(/^\s*\{\s*"narration"\s*:\s*"/i, "");
  out = out.replace(/"\s*,\s*"proposedEvents"[\s\S]*$/i, "");
  out = out.replace(/\\n/g, "\n").replace(/\\"/g, '"');

  // 2. markdown 强调/标题/引用/行内代码
  out = out.replace(/^#{1,6}\s*/gm, "");
  out = out.replace(/(\*\*|__|`)/g, "");
  out = out.replace(/^\s*>\s?/gm, "");

  // 3. HTML 标签（模型偶尔输出 <br>）
  out = out.replace(/<[^>]{1,40}>/g, "");

  // 4. 台词与舞台说明
  out = stripStageDirectionLines(out);
  const speechResult = stripQuotedSpeech(out);
  out = speechResult.cleaned;
  out = stripInlineStageDirections(out);

  // 5. 套话
  for (const [pattern, replacement] of [...CLICHES, ...EXTRA_CLICHES]) {
    out = out.replace(pattern, replacement as string);
  }

  return tidyPunctuation(out);
}

export type NarrationIssueSeverity = "hard" | "soft";

export interface NarrationIssue {
  code: "empty" | "vague" | "too_long" | "opening_repeat" | "sentence_start_repeat" | "cliche" | "quoted_speech" | "agency_violation";
  detail: string;
  severity: NarrationIssueSeverity;
}

export interface NarrationVerification {
  ok: boolean;
  issues: NarrationIssue[];
}

export interface VaguenessVerdict {
  vague: boolean;
  reason?: string;
}

const AGENCY_PATTERNS = [
  /你(?:决定|暗自决定|下定决心|不由自主地|情不自禁地|无可奈何地)/,
  /你心里(?:想|暗想|感到|觉得|清楚|明白|盘算)/,
  /你感到(?:一阵|无比|极其|深深的|有些)?(?:绝望|恐惧|害怕|悲伤|愤怒|欣喜|羞愧|内疚)/,
  /你的脑海中(?:浮现|闪过|回荡)/,
  /你心中(?:涌起|升起|充满|满是)/,
];

/**
 * 剥夺玩家自主权判定：禁止 AI 旁白替玩家做心理决策、感受设定或动作主张。
 */
export function detectAgencyViolation(text: string): { violated: boolean; reason?: string } {
  for (const pattern of AGENCY_PATTERNS) {
    const match = text.match(pattern);
    if (match) {
      return { violated: true, reason: `旁白代替玩家做心理或动作决策（命中：「${match[0]}」）` };
    }
  }
  return { violated: false };
}

/**
 * 空转判定：没有对话、没有提议事件、也没有可操作信息的短段落。
 * 判为空转时调用方应回退本地叙述（本地叙述至少会交代动作与结果）。
 * 收紧具体信息判定：要求与场景实体交集（可选 sceneEntityNames）。
 */
export function detectVagueness(input: {
  narration: string;
  dialogueCount: number;
  proposedEventCount: number;
  /** 场景实体名（地点/NPC/物品）；提供时要求叙述与其有交集才算具体 */
  sceneEntityNames?: string[];
}): VaguenessVerdict {
  const text = input.narration.trim();
  if (input.dialogueCount > 0 || input.proposedEventCount > 0) return { vague: false };
  if (text.length >= MIN_SUBSTANTIVE_LENGTH) return { vague: false };
  // 具体动作/物件：覆盖常见叙事动词
  const hasConcrete =
    /[「」“”"]|\d|拿|走|推|拉|递|放|坐|站|跑|看|说|问|答|打|抓|躲|吃|喝|搬|抬|抗|握|开|关|敲|拽|系|解|切|砍|挖|爬|跳|靠|倚|转|伸|收|接|扔|踢|踩|蹲|跪|躺|醒|睡|摇|挥|擦|洗|煮|烤|倒|盛|装|卸|背|抱|扶|牵|追|逃|拦|挡|攻|守|射|掷|亮|灭|响|晃|漏|滴|流|燃|冒|裂|碎|塌|递|换|买|卖|付|数|翻|合|锁|拴|盖|掀|挑|举|按|摸|碰|拍|攒|捏|撕|缝|磨|钉|锯|点|冲|笑|哭|喊|叫|骂|叹|哼|咳/.test(
      text,
    );
  if (!hasConcrete) return { vague: true, reason: `叙述过短且没有可执行信息（${text.length} 字）` };
  // 收紧：提供了场景实体名时，要求叙述与其实有交集
  if (input.sceneEntityNames && input.sceneEntityNames.length > 0) {
    const hasEntityRef = input.sceneEntityNames.some((name) => name.length >= 2 && text.includes(name));
    if (!hasEntityRef && text.length < MIN_SUBSTANTIVE_LENGTH) {
      return { vague: true, reason: `叙述未提及任何场景实体（${text.length} 字）` };
    }
  }
  return { vague: false };
}

/** 取句首两字（归一化后），用于检测连续同一种开头 */
function sentenceStart(sentence: string): string {
  return normalizeText(sentence).slice(0, 2);
}

/** 句子切分（中文标点 + 换行） */
function splitSentences(text: string): string[] {
  return text
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 旁白复核。
 *
 * 硬问题（ok=false）：空、空转。调用方应回退本地叙述。
 * 软问题：超长、开场重复、句首重复、套话、引号台词残留。作为质量重试反馈。
 */
export function verifyNarration(input: {
  narration: string;
  proposedEventCount: number;
  targetLength: number;
  /** 最近几轮的旁白文本（按时间顺序） */
  history?: string[];
  /** 对白条数（可选，默认 0；调用侧接线归 #23） */
  dialogueCount?: number;
  /** 场景实体名（用于收紧空转判定） */
  sceneEntityNames?: string[];
}): NarrationVerification {
  const issues: NarrationIssue[] = [];
  const text = input.narration.trim();
  if (!text) {
    issues.push({ code: "empty", detail: "旁白为空", severity: "hard" });
    return { ok: false, issues };
  }
  const vague = detectVagueness({
    narration: text,
    dialogueCount: input.dialogueCount ?? 0,
    proposedEventCount: input.proposedEventCount,
    sceneEntityNames: input.sceneEntityNames,
  });
  if (vague.vague) {
    issues.push({ code: "vague", detail: vague.reason ?? "叙述空转", severity: "hard" });
  }
  const agency = detectAgencyViolation(text);
  if (agency.violated) {
    issues.push({ code: "agency_violation", detail: agency.reason ?? "代管玩家意志", severity: "hard" });
  }
  if (text.length > input.targetLength * 2) {
    issues.push({
      code: "too_long",
      detail: `旁白 ${text.length} 字，超过目标 ${input.targetLength} 字的 2 倍`,
      severity: "soft",
    });
  }
  const history = input.history ?? [];
  const opening = normalizeText(text).slice(0, 6);
  if (opening.length >= 4 && history.some((past) => normalizeText(past).slice(0, 6) === opening)) {
    issues.push({ code: "opening_repeat", detail: `开场与最近一轮相同（${text.slice(0, 8)}…）`, severity: "soft" });
  }
  const sentences = splitSentences(text);
  if (sentences.length >= 4) {
    const starts = sentences.slice(-6).map(sentenceStart);
    const counts = new Map<string, number>();
    for (const start of starts) if (start) counts.set(start, (counts.get(start) ?? 0) + 1);
    const worst = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    if (worst && worst[1] >= 3) {
      issues.push({ code: "sentence_start_repeat", detail: `连续多句以「${worst[0]}」开头`, severity: "soft" });
    }
  }
  if (QUOTE_PATTERN.test(text)) {
    issues.push({ code: "quoted_speech", detail: "旁白里仍有引号台词", severity: "soft" });
  }
  // 套话检测：使用新建 RegExp（无 g 标志）避免 lastIndex 状态污染
  const clicheHits = [...CLICHES, ...EXTRA_CLICHES].filter(([pattern]) => new RegExp(pattern.source).test(text)).length;
  if (clicheHits >= 2) {
    issues.push({ code: "cliche", detail: `检测到 ${clicheHits} 处套话句式`, severity: "soft" });
  }
  return { ok: !issues.some((i) => i.severity === "hard"), issues };
}
