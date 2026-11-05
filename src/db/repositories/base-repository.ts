/**
 * Repository 基类：通用 CRUD 与索引查询。
 * 领域模块只允许通过 Repository 访问 IndexedDB。
 */

import { requestToPromise, runInStore, runInTransaction } from "../indexed-db";
import { deepClone } from "../clone";
import type { StoreName } from "../schema";

export interface Entity {
  id: string;
}

/**
 * Repository 基类。
 * 注意：put/putMany 入口统一做 deepClone —— Vue/Pinia 的响应式代理（Proxy）
 * 无法被 IndexedDB 的结构化克隆序列化（Chrome 抛 DataCloneError）。
 * Repository 是 Vue 世界与存储世界的边界，边界之内只允许纯数据。
 */
export class BaseRepository<T extends Entity> {
  constructor(protected readonly storeName: StoreName) {}

  async get(id: string): Promise<T | undefined> {
    return runInStore(this.storeName, "readonly", (store) =>
      requestToPromise<T | undefined>(store.get(id) as IDBRequest<T | undefined>),
    );
  }

  async getAll(limit?: number): Promise<T[]> {
    return runInStore(this.storeName, "readonly", (store) => {
      const request = limit ? store.getAll(undefined, limit) : store.getAll();
      return requestToPromise<T[]>(request as IDBRequest<T[]>);
    });
  }

  async count(): Promise<number> {
    return runInStore(this.storeName, "readonly", (store) => requestToPromise<number>(store.count()));
  }

  async put(entity: T): Promise<void> {
    await runInStore(this.storeName, "readwrite", (store) => {
      store.put(deepClone(entity));
    });
  }

  /** 单事务批量写入（事务原子性） */
  async putMany(entities: T[]): Promise<void> {
    if (entities.length === 0) return;
    await runInTransaction([this.storeName], "readwrite", (tx) => {
      const store = tx.objectStore(this.storeName);
      for (const entity of entities) store.put(deepClone(entity));
    });
  }

  /** 单事务新增多条记录；主键冲突时事务整体失败，不覆盖已有内容。 */
  async addMany(entities: T[]): Promise<void> {
    if (entities.length === 0) return;
    await runInTransaction([this.storeName], "readwrite", (tx) => {
      const store = tx.objectStore(this.storeName);
      for (const entity of entities) store.add(deepClone(entity));
    });
  }

  async delete(id: string): Promise<void> {
    await runInStore(this.storeName, "readwrite", (store) => {
      store.delete(id);
    });
  }

  async deleteMany(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await runInTransaction([this.storeName], "readwrite", (tx) => {
      const store = tx.objectStore(this.storeName);
      for (const id of ids) store.delete(id);
    });
  }

  /** 按索引等值/范围查询 */
  async byIndex(indexName: string, value: IDBValidKey | IDBKeyRange): Promise<T[]> {
    return runInStore(this.storeName, "readonly", (store) => {
      const index = store.index(indexName);
      return requestToPromise<T[]>(index.getAll(value) as IDBRequest<T[]>);
    });
  }

  /** 按索引范围查询 */
  async byIndexRange(indexName: string, range: IDBKeyRange | null): Promise<T[]> {
    return runInStore(this.storeName, "readonly", (store) => {
      const index = store.index(indexName);
      const request = range ? index.getAll(range) : index.getAll();
      return requestToPromise<T[]>(request as IDBRequest<T[]>);
    });
  }

  /**
   * 按索引计数（原生 O(1) / O(log N) 级统计，避免加载全量实体反序列化）
   */
  async countByIndex(indexName: string, range?: IDBValidKey | IDBKeyRange): Promise<number> {
    return runInStore(this.storeName, "readonly", (store) => {
      const index = store.index(indexName);
      return requestToPromise<number>(range !== undefined ? index.count(range) : index.count());
    });
  }

  /**
   * 按索引检索首个键（游标只读取第一条 key 即返回，常数开销）
   * 默认 direction = "next"（最小），传入 "prev" 可用于以 O(log N) 获取最大索引键
   */
  async firstKeyByIndex(
    indexName: string,
    range?: IDBValidKey | IDBKeyRange,
    direction: "next" | "nextunique" | "prev" | "prevunique" = "next",
  ): Promise<IDBValidKey | undefined> {
    return runInStore(this.storeName, "readonly", (store) => {
      const index = store.index(indexName);
      return new Promise<IDBValidKey | undefined>((resolve, reject) => {
        const req = (index.openKeyCursor ? index.openKeyCursor(range, direction) : index.openCursor(range, direction));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            resolve(cursor.key);
          } else {
            resolve(undefined);
          }
        };
        req.onerror = () => reject(req.error);
      });
    });
  }
}
