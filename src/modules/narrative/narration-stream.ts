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

/** 转义字符→实际字符映射（增量解码与一次性解码共用） */
const UNESCAPE_MAP: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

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
 *
 * 内部维护扫描位置与解码状态，只处理新增片段（O(n)）；
 * 旧实现每次 push 都从 buffer 头部重新扫描解码，总代价 O(n²)。
 */
export class NarrationStreamExtractor {
  private buffer = "";
  /** 已解码的旁白文本 */
  private decoded = "";
  /** 已发出的字符数 */
  private emitted = 0;
  /** 下次继续扫描的位置 */
  private scanPos = 0;
  /** 是否已定位到 "narration": " 键 */
  private keyFound = false;
  /** 字符串值是否已闭合（闭合后不再扫描） */
  private closed = false;

  push(delta: string): string {
    if (!delta) return "";
    this.buffer += delta;
    this.scanIncremental();
    if (this.decoded.length <= this.emitted) return "";
    const fresh = this.decoded.slice(this.emitted);
    this.emitted = this.decoded.length;
    return fresh;
  }

  /** 从上次停下的位置继续扫描，不完整转义留待下一段增量 */
  private scanIncremental(): void {
    if (this.closed) return;
    if (!this.keyFound) {
      const match = KEY_PATTERN.exec(this.buffer);
      if (!match) return;
      this.keyFound = true;
      this.scanPos = match.index + match[0].length;
    }
    let i = this.scanPos;
    while (i < this.buffer.length) {
      const ch = this.buffer[i];
      if (ch === '"') {
        this.closed = true;
        i += 1;
        break;
      }
      if (ch === "\\") {
        // 末尾不完整的转义：先不吐，等下一段增量
        if (i + 1 >= this.buffer.length) break;
        const next = this.buffer[i + 1];
        if (next === "u") {
          // \uXXXX 不完整时停止（否则已吐出的字符会被后续增量改写）
          if (i + 6 > this.buffer.length) break;
          const hex = this.buffer.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) break;
          this.decoded += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
        this.decoded += UNESCAPE_MAP[next] ?? next;
        i += 2;
        continue;
      }
      this.decoded += ch;
      i += 1;
    }
    this.scanPos = i;
  }

  get text(): string {
    return this.decoded;
  }

  get raw(): string {
    return this.buffer;
  }
}
