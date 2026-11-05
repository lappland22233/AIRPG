/**
 * 倒排索引：关键词 → 记忆 ID。轻量实现（分词 = 二元+单词），无外部依赖。
 * 支持 IDF 加权、文档长度归一、停用词过滤、精确删除与批量重建。
 */

/** 基础停用词（中文高频虚词 + 英文常见词） */
const STOPWORDS = new Set([
  // 中文
  "的是", "是一", "不一", "了一", "一个", "这个", "那个", "什么", "没有",
  "可以", "已经", "因为", "所以", "但是", "而且", "或者", "如果",
  "他们", "我们", "你们", "自己", "这样", "那样", "非常", "真的",
  // 英文
  "the", "is", "at", "in", "on", "of", "to", "and", "or", "for",
  "an", "it", "be", "as", "by", "no", "not", "are", "was", "were",
]);

export class InvertedIndex {
  private readonly index = new Map<string, Set<string>>();
  /** 文档长度（token 数，用于 BM25 风格归一） */
  private readonly docLengths = new Map<string, number>();
  /** doc → tokens 映射（精确删除用，避免全量遍历） */
  private readonly docTokens = new Map<string, string[]>();
  /** 阶段五长局优化：维护总 token 累计值，使平均长度计算达到 O(1) */
  private totalTokensSum = 0;
  /** 平均文档长度（IDF/归一计算用） */
  private avgDocLength = 0;

  /** 简单中英文分词：英文按单词，中文按二字滑窗，过滤停用词 */
  static tokenize(text: string): string[] {
    const tokens: string[] = [];
    const lower = text.toLowerCase();
    // 英文/数字单词
    for (const word of lower.match(/[a-z0-9_]+/g) ?? []) {
      if (word.length >= 2 && !STOPWORDS.has(word)) tokens.push(word);
    }
    // 中文二字滑窗
    const cjk = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
    for (const segment of cjk) {
      if (segment.length === 1) {
        if (!STOPWORDS.has(segment)) tokens.push(segment);
        continue;
      }
      for (let i = 0; i < segment.length - 1; i++) {
        const bigram = segment.slice(i, i + 2);
        if (!STOPWORDS.has(bigram)) tokens.push(bigram);
      }
    }
    return tokens;
  }

  add(docId: string, text: string): void {
    this.remove(docId);
    const tokens = InvertedIndex.tokenize(text);
    this.docLengths.set(docId, tokens.length);
    this.totalTokensSum += tokens.length;
    this.docTokens.set(docId, tokens);
    for (const token of tokens) {
      let set = this.index.get(token);
      if (!set) {
        set = new Set();
        this.index.set(token, set);
      }
      set.add(docId);
    }
    this.recalcAvgLength();
  }

  /** 精确删除：按 doc→tokens 映射只清理该文档贡献的 token，不全量遍历 */
  remove(docId: string): void {
    const tokens = this.docTokens.get(docId);
    if (tokens) {
      for (const token of tokens) {
        const set = this.index.get(token);
        if (set) {
          set.delete(docId);
          if (set.size === 0) this.index.delete(token);
        }
      }
      this.docTokens.delete(docId);
    } else {
      // 兼容旧数据：无 docTokens 记录时回退全量清理
      for (const [token, set] of this.index) {
        set.delete(docId);
        if (set.size === 0) this.index.delete(token);
      }
      this.docTokens.delete(docId);
    }
    const oldLen = this.docLengths.get(docId);
    if (oldLen !== undefined) {
      this.totalTokensSum -= oldLen;
    }
    this.docLengths.delete(docId);
    this.recalcAvgLength();
  }

  /**
   * 查询：返回匹配文档及 IDF 加权分数。
   * 去重复 token 计分，应用文档长度归一。
   */
  query(text: string): Map<string, number> {
    const tokens = InvertedIndex.tokenize(text);
    const uniqueTokens = [...new Set(tokens)];
    const scores = new Map<string, number>();
    const totalDocs = this.docLengths.size || 1;

    for (const token of uniqueTokens) {
      const docs = this.index.get(token);
      if (!docs) continue;
      // IDF: log((N - df + 0.5) / (df + 0.5) + 1)
      const df = docs.size;
      const idf = Math.log((totalDocs - df + 0.5) / (df + 0.5) + 1);
      for (const doc of docs) {
        const docLen = this.docLengths.get(doc) ?? 1;
        // BM25 风格长度归一：k1=1.2, b=0.75
        const norm = 1.2 / (1.2 + 0.75 * (docLen / (this.avgDocLength || 1) - 1) + 0.75);
        scores.set(doc, (scores.get(doc) ?? 0) + idf * norm);
      }
    }
    return scores;
  }

  /** 批量加载：清空重建（memory-index.loadAll 使用） */
  bulkLoad(entries: Array<{ docId: string; text: string }>): void {
    this.clear();
    for (const { docId, text } of entries) {
      const tokens = InvertedIndex.tokenize(text);
      this.docLengths.set(docId, tokens.length);
      this.totalTokensSum += tokens.length;
      this.docTokens.set(docId, tokens);
      for (const token of tokens) {
        let set = this.index.get(token);
        if (!set) {
          set = new Set();
          this.index.set(token, set);
        }
        set.add(docId);
      }
    }
    this.recalcAvgLength();
  }

  get size(): number {
    return this.docLengths.size;
  }

  clear(): void {
    this.index.clear();
    this.docLengths.clear();
    this.docTokens.clear();
    this.totalTokensSum = 0;
    this.avgDocLength = 0;
  }

  private recalcAvgLength(): void {
    this.avgDocLength = this.docLengths.size > 0 ? this.totalTokensSum / this.docLengths.size : 0;
  }
}
