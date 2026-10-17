/**
 * 倒排索引：关键词 → 记忆 ID。轻量实现（分词 = 二元+单词），无外部依赖。
 */

export class InvertedIndex {
  private readonly index = new Map<string, Set<string>>();
  /** 文档长度（用于相关性归一） */
  private readonly docLengths = new Map<string, number>();

  /** 简单中英文分词：英文按单词，中文按二字滑窗 */
  static tokenize(text: string): string[] {
    const tokens: string[] = [];
    const lower = text.toLowerCase();
    // 英文/数字单词
    for (const word of lower.match(/[a-z0-9_]+/g) ?? []) {
      if (word.length >= 2) tokens.push(word);
    }
    // 中文二字滑窗
    const cjk = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
    for (const segment of cjk) {
      if (segment.length === 1) {
        tokens.push(segment);
        continue;
      }
      for (let i = 0; i < segment.length - 1; i++) {
        tokens.push(segment.slice(i, i + 2));
      }
    }
    return tokens;
  }

  add(docId: string, text: string): void {
    this.remove(docId);
    const tokens = InvertedIndex.tokenize(text);
    this.docLengths.set(docId, tokens.length);
    for (const token of tokens) {
      let set = this.index.get(token);
      if (!set) {
        set = new Set();
        this.index.set(token, set);
      }
      set.add(docId);
    }
  }

  remove(docId: string): void {
    for (const set of this.index.values()) set.delete(docId);
    this.docLengths.delete(docId);
  }

  /** 查询：返回匹配文档及匹配token数 */
  query(text: string): Map<string, number> {
    const tokens = InvertedIndex.tokenize(text);
    const scores = new Map<string, number>();
    for (const token of tokens) {
      const docs = this.index.get(token);
      if (!docs) continue;
      for (const doc of docs) {
        scores.set(doc, (scores.get(doc) ?? 0) + 1);
      }
    }
    return scores;
  }

  get size(): number {
    return this.docLengths.size;
  }

  clear(): void {
    this.index.clear();
    this.docLengths.clear();
  }
}
