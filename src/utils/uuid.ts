/**
 * UUID 生成（共享工具层）：优先 Web Crypto API，降级到随机实现。
 * 视图与组件请从这里引用（`@/db/uuid` 为兼容转发）。
 */

export function uuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return c.randomUUID();
  }
  // 降级：v4 风格
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/** 前缀化 ID（便于调试识别实体类型） */
export function prefixedId(prefix: string): string {
  return `${prefix}_${uuid()}`;
}
