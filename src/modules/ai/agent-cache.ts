/** Bounded, scope-keyed caches. Store promises before work starts to coalesce reads. */
export class AgentCache {
  private entries = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;
  constructor(private limit = 128) {}
  async get<T>(key: string, compute: () => T | Promise<T>): Promise<T> {
    const existing = this.entries.get(key);
    if (existing) {
      this.hits++;
      this.entries.delete(key);
      this.entries.set(key, existing);
      return structuredClone(await existing) as T;
    }
    this.misses++;
    const pending = Promise.resolve().then(compute);
    this.entries.set(key, pending);
    if (this.entries.size > this.limit) this.entries.delete(this.entries.keys().next().value!);
    try { return structuredClone(await pending); }
    catch (error) { if (this.entries.get(key) === pending) this.entries.delete(key); throw error; }
  }
  clear(): void { this.entries.clear(); }
  stats() { return { hits: this.hits, misses: this.misses, size: this.entries.size,
    hitRate: this.hits + this.misses ? this.hits / (this.hits + this.misses) : null }; }
}
export const agentQueryCache = new AgentCache();
export const agentPrefixCache = new AgentCache(32);
