/**
 * 叙事风格守卫：降低「AI 味」，并在叙述空转时回退本地叙述。
 *
 * 两个职责：
 * 1. **去套路词**：把中文 AI 写作的高频套话按短语替换掉（只在句内做替换，不改变事实）；
 * 2. **空转检测**：几句话、没有对话、没有任何提议事件、也没有可感知细节的「氛围描写」，
 *    对推进剧情毫无用处——判为空转，由调用方回退到本地叙述并提示。
 *
 * 注意：这是**启发式**，不是审美裁判。只拦最典型的套话与最空的段落，宁可放过不可错杀。
 */

/** 高频套话（按长度降序替换，避免短词先吃掉长词） */
const CLICHES: Array<[RegExp, string]> = [
  [/(仿佛|似乎|好像)在诉说着?[^，。！？]*[，。]/g, "。"],
  [/空气中(?:仿佛|似乎)?弥漫着[^，。！？]*[，。]/g, ""],
  [/(不禁|不由得)(?:微微一|微微)?(?:一)?(颤|愣|怔|笑|叹|皱)/g, "$2"],
  [/微微(?:一笑|一愣|一颤|点头|皱眉)/g, "点头"],
  [/一丝(?:不易察觉的)?(?:笑意|苦笑|不安|犹豫|寒意)/g, ""],
  [/嘴角(?:微微)?(?:勾起|上扬)(?:一抹|一丝)?(?:弧度|笑意)?/g, "笑了一下"],
  [/眼中(?:闪过|划过)(?:一抹|一丝)?[^，。]*[，。]/g, ""],
  [/心中(?:五味杂陈|百感交集|涌起[^，。]*)/g, ""],
  [/深吸(?:了)?一口气/g, "喘了口气"],
  [/这一切(?:都|似乎|仿佛)?/g, ""],
  [/某种(?:难以言喻|说不清|莫名)的/g, ""],
  [/在这个(?:世界|时代|地方)(?:里)?/g, ""],
  [/命运的(?:齿轮|轮盘)[^，。]*[，。]/g, ""],
  [/[，。]{2,}/g, "。"],
];

/** 至少这么长才算「有实感」的叙述（不含提议事件时） */
const MIN_SUBSTANTIVE_LENGTH = 90;

/** 去掉套话并收拾标点 */
export function sanitizeNarration(text: string): string {
  let safe = text;
  for (const [pattern, replacement] of CLICHES) safe = safe.replace(pattern, replacement);
  return safe
    .replace(/[ \t]+/g, " ")
    .replace(/。{2,}/g, "。")
    .replace(/^[，。；、\s]+/, "")
    .trim();
}

export interface VaguenessVerdict {
  vague: boolean;
  reason?: string;
}

/**
 * 空转判定：没有对话、没有提议事件、没有数字/专有名词之外的「可操作信息」的短段落。
 * 判为空转时调用方应回退本地叙述（本地叙述至少会交代动作与结果）。
 */
export function detectVagueness(input: {
  narration: string;
  dialogueCount: number;
  proposedEventCount: number;
}): VaguenessVerdict {
  const text = input.narration.trim();
  if (input.dialogueCount > 0 || input.proposedEventCount > 0) return { vague: false };
  if (text.length >= MIN_SUBSTANTIVE_LENGTH) return { vague: false };
  // 短 + 无对话 + 无事件：再看是否连具体动作/物品都没有（纯氛围描写）
  const hasConcrete = /[「」“”"]|\d|拿|走|推|拉|递|放|坐|站|跑|看|说|问|答|打|抓|躲|吃|喝/.test(text);
  if (hasConcrete) return { vague: false };
  return { vague: true, reason: `叙述过短且没有可执行信息（${text.length} 字）` };
}
