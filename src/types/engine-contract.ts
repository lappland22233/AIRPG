/**
 * 引擎内部契约：插件与领域模块共享的只读/输入类型。
 * 从 character / quests 再导出，避免循环依赖路径混乱。
 */

export type { CharacterState, ItemInstance, LocationRuntime, PromiseRecord } from "./character";
export type { QuestState } from "./quests";
export type { MemoryRecordInput } from "./memory-input";
