/**
 * 纯数据领域对象的深拷贝。
 * 说明：Vue/Pinia 的响应式代理是 Proxy，Chrome 的 structuredClone 会对其抛出
 * DataCloneError；且 IndexedDB 写入本身也走结构化克隆。世界定义、角色状态等
 * 领域对象均为纯 JSON 数据，使用 JSON 往返拷贝最稳妥、可序列化、可复现。
 */

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
