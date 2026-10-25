/**
 * 流式旁白抽取（2026-10-20 新增）。
 *
 * 模型的 JSON 增量是 `{"narration":"雾散了一…` 这样的片段。修前直接把原始增量写进
 * `NarrativeEntry.narration`，一旦后续解析失败，玩家会看到 `{"narration":…` 并入库。
 *
 * 这里只从增量里解码 `narration` 字段的字符串值，输出**纯旁白文本**；
 * 没找到字段（或还没开始写正文）时返回空串，调用方就不会显示任何内容。
 *
 * 注意：这是一个宽松的增量抽取器，不替代严格 JSON 解析——
 * 解析仍由 `parseNarrationResponse` 完成。
 */

const KEY_PATTERN = /"narration"\s*:\s*"/;

/**
 * 从当前完整缓冲里解码 narration 值（未闭合也返回已解码部分）。
 * 返回 null 表示还没出现 `"narration": "`。
 */
export function extractNarrationString(raw: string): string | null {
  const match = KEY_PATTERN.exec(raw);
  if (!match) return null;
  let i = match.index + match[0].length;
  let out = "";
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '"') return out;
    if (ch === "\\") {
      // 末尾不完整的转义：先不吐，等下一段增量
      if (i + 1 >= raw.length) return out;
      const next = raw[i + 1];
      switch (next) {
        case '"':
          out += '"';
          i += 2;
          continue;
        case "\\":
          out += "\\";
          i += 2;
          continue;
        case "/":
          out += "/";
          i += 2;
          continue;
        case "b":
          out += "\b";
          i += 2;
          continue;
        case "f":
          out += "\f";
          i += 2;
          continue;
        case "n":
          out += "\n";
          i += 2;
          continue;
        case "r":
          out += "\r";
          i += 2;
          continue;
        case "t":
          out += "\t";
          i += 2;
          continue;
        case "u": {
          // \uXXXX 不完整时停止（否则已吐出的字符会被后续增量改写）
          if (i + 6 > raw.length) return out;
          const hex = raw.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return out;
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
        default:
          out += next;
          i += 2;
          continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * 增量抽取器：每次 push 返回「新增的纯旁白文本」。
 * `text` 返回当前已解码的完整旁白（供断言/调试）。
 */
export class NarrationStreamExtractor {
  private buffer = "";
  private emitted = 0;

  push(delta: string): string {
    if (!delta) return "";
    this.buffer += delta;
    const decoded = extractNarrationString(this.buffer);
    if (decoded === null) return "";
    if (decoded.length <= this.emitted) return "";
    const fresh = decoded.slice(this.emitted);
    this.emitted = decoded.length;
    return fresh;
  }

  get text(): string {
    return extractNarrationString(this.buffer) ?? "";
  }

  get raw(): string {
    return this.buffer;
  }
}
