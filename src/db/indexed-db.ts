/**
 * IndexedDB 薄封装：版本化 upgrade、事务助手、错误分类、多标签处理。
 * 这是唯一允许直接访问 indexedDB 全局对象的模块。
 */

import { DB_NAME, DB_VERSION, upgradeDatabase, type StoreName } from "./schema";

export type DbErrorKind =
  | "unsupported"
  | "version"
  | "quota"
  | "transaction"
  | "not_found"
  | "corrupt"
  | "blocked"
  | "unknown";

export class DbError extends Error {
  constructor(
    public readonly kind: DbErrorKind,
    message: string,
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "DbError";
  }
}

export function isIndexedDbAvailable(): boolean {
  try {
    return typeof indexedDB !== "undefined" && indexedDB !== null;
  } catch {
    return false;
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function classifyError(error: unknown): DbError {
  if (error instanceof DbError) return error;
  if (error instanceof DOMException) {
    switch (error.name) {
      case "QuotaExceededError":
        return new DbError("quota", "浏览器存储配额不足，请清理本地数据或导出备份后删除旧存档。", error);
      case "VersionError":
        return new DbError("version", "数据库版本冲突，请刷新页面重试。", error);
      case "TransactionInactiveError":
        return new DbError("transaction", "数据库事务已关闭，操作未生效。", error);
      case "AbortError":
        return new DbError("transaction", "数据库事务被中止，操作未生效。", error);
      case "ConstraintError":
        return new DbError("transaction", "数据唯一性冲突（其他标签页可能已提交新回合），请刷新后重试。", error);
      case "InvalidStateError":
        return new DbError("blocked", "数据库连接已失效或被其他标签页打断，请刷新重试。", error);
      default:
        return new DbError("unknown", `数据库错误：${error.name}`, error);
    }
  }
  return new DbError("unknown", "未知数据库错误", error);
}

/** 打开（并必要时升级）数据库；单例复用 */
export function openDatabase(): Promise<IDBDatabase> {
  if (!isIndexedDbAvailable()) {
    return Promise.reject(new DbError("unsupported", "当前浏览器不支持 IndexedDB，无法使用本地存档功能。"));
  }
  if (dbPromise) return dbPromise;

  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const tx = request.transaction;
      if (!tx) {
        reject(new DbError("version", "升级事务缺失"));
        settled = true;
        return;
      }
      try {
        upgradeDatabase(tx, event.oldVersion);
      } catch (error) {
        try {
          tx.abort();
        } catch {
          /* 已中止则忽略 */
        }
        settled = true;
        reject(classifyError(error));
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      // A blocked request may eventually succeed after its caller has already
      // retried. Close that abandoned connection so it cannot block upgrades.
      if (settled) {
        db.close();
        return;
      }
      // 多标签页：其他标签请求新版本时关闭连接，避免阻塞
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      db.onclose = () => {
        dbPromise = null;
      };
      settled = true;
      resolve(db);
    };

    request.onerror = () => {
      if (dbPromise === opening) dbPromise = null;
      if (!settled) reject(classifyError(request.error));
    };

    request.onblocked = () => {
      if (!settled) {
        settled = true;
        if (dbPromise === opening) dbPromise = null;
        reject(
          new DbError(
            "blocked",
            "数据库升级被其他标签页阻塞，请关闭其他使用本应用的标签页后重试。",
          ),
        );
      }
    };
  });
  dbPromise = opening;
  return dbPromise;
}

/** 请求转 Promise */
export function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(classifyError(request.error));
  });
}

/**
 * 存储配额不足判定（阶段一 P1-3）。
 *
 * `store.put()` 抛出的 `QuotaExceededError` 是裸 `DOMException`（`runInTransaction`
 * 直接重抛 work 的原始错误），而事务 `onerror`/`onabort` 路径给的是 `DbError`，
 * 两条路径都要认出来，否则调用方拿不到「该裁剪了」这个信号。
 */
export function isQuotaError(error: unknown): boolean {
  if (error instanceof DbError) return error.kind === "quota";
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "QuotaExceededError";
  }
  return /quota|配额/i.test(String((error as Error | null)?.message ?? ""));
}

/**
 * 事务助手：work 中创建的所有请求随事务提交；任一步失败整体回滚。
 *
 * P2-18 修复：事件处理器**在调用 work 之前**挂载。旧实现在 `await work(tx)` 之后才挂
 * `oncomplete`——若 work 中 await 了非 IndexedDB 的 Promise，事务会提前结束，
 * 之后挂上的 oncomplete 永不触发（调用方永久挂起）。现在既不会漏事件，
 * 也会在检测到「事务先于 work 结束」时显式告警（写入可能不属于本次事务）。
 */
export async function runInTransaction<T>(
  stores: StoreName[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => T | Promise<T>,
): Promise<T> {
  const db = await openDatabase();
  const tx = db.transaction(stores, mode);
  let finished = false;
  const completion = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => {
      finished = true;
      resolve();
    };
    tx.onerror = (event) => {
      const request = event.target as IDBRequest | null;
      reject(classifyError(request?.error ?? tx.error));
    };
    tx.onabort = () => {
      finished = true;
      reject(classifyError(tx.error ?? new Error("事务中止")));
    };
  });

  let result: T | undefined;
  let workError: unknown;
  let failed = false;
  try {
    result = await work(tx);
  } catch (error) {
    failed = true;
    workError = error;
    try {
      tx.abort();
    } catch {
      /* 已中止则忽略 */
    }
  }
  if (!failed && finished) {
    console.warn(
      "[worldloom] 事务在回调返回前已结束：work 中 await 了非 IndexedDB 的 Promise，本次写入可能未包含在该事务中",
    );
  }
  function resolveWorkError(err: unknown): Error {
    if (err instanceof DbError) return err;
    if (typeof DOMException !== "undefined" && err instanceof DOMException) {
      return classifyError(err);
    }
    return err instanceof Error ? err : classifyError(err);
  }

  try {
    await completion;
  } catch (error) {
    throw failed ? resolveWorkError(workError) : error;
  }
  if (failed) throw resolveWorkError(workError);
  return result as T;
}

/** 单仓库便捷助手 */
export async function runInStore<T>(
  store: StoreName,
  mode: IDBTransactionMode,
  work: (objectStore: IDBObjectStore) => T | Promise<T>,
): Promise<T> {
  return runInTransaction([store], mode, async (tx) => work(tx.objectStore(store)));
}

/** 测试用：重置单例（不关闭真实数据库之外的场景） */
export function resetDbSingletonForTests(): void {
  dbPromise = null;
}

/** 估算存储用量 */
export async function estimateStorage(): Promise<{ usage: number; quota: number } | null> {
  try {
    if (typeof navigator !== "undefined" && navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      return { usage: est.usage ?? 0, quota: est.quota ?? 0 };
    }
  } catch {
    /* 忽略 */
  }
  return null;
}

/**
 * 持久化存储状态（阶段一 P1-4）。
 *
 * 浏览器默认按「空闲空间 + 启发式」管理站点数据，磁盘吃紧时可以在没有任何提示的
 * 情况下清掉整个 IndexedDB —— 对本应用而言那就是全部存档。`navigator.storage.persist()`
 * 请求豁免这种最佳努力清理。
 *
 * @returns `true` = 已持久化；`false` = 请求被拒或环境不支持（`unsupported` 标注原因）
 */
export interface PersistenceStatus {
  persisted: boolean;
  /** 环境不支持相关 API（旧浏览器 / 非安全上下文 / Node 测试环境） */
  unsupported: boolean;
}

export async function queryPersistedStorage(): Promise<PersistenceStatus> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.persisted) {
      return { persisted: false, unsupported: true };
    }
    return { persisted: await navigator.storage.persisted(), unsupported: false };
  } catch {
    return { persisted: false, unsupported: true };
  }
}

export async function requestPersistedStorage(): Promise<PersistenceStatus> {
  try {
    if (typeof navigator === "undefined" || !navigator.storage?.persist) {
      return queryPersistedStorage();
    }
    await navigator.storage.persist();
  } catch {
    /* 请求失败也要回报当前状态 */
  }
  return queryPersistedStorage();
}
