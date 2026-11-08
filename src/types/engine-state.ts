/**
 * 引擎运行时状态类型（供 types/plugin.ts 做类型引用，避免循环依赖）。
 * 实际定义在 modules/engine/game-state.ts。
 */

export interface GameState {
  worldId: string;
  timelineId: string;
  world: import("./world").WorldDefinition;
  characters: Map<string, import("./character").CharacterState>;
  itemInstances: Map<string, import("./character").ItemInstance>;
  quests: Map<string, import("./quests").QuestState>;
  locationRuntime: Map<string, import("./character").LocationRuntime>;
  /** 运行时动态新增的地点（LOCATION_ADDED 归约产物；对应 modules/engine/game-state.ts 的同名字段） */
  dynamicLocations: import("./world").LocationDefinition[];
  /** 与 dynamicLocations 同批新增的连接 */
  dynamicConnections: import("./world").LocationConnection[];
  /** 运行时动态新增的物品定义（ITEM_ADDED 归约产物） */
  dynamicItems: import("./world").ItemDefinition[];
  /** 运行时动态新增的任务定义（QUEST_ADDED 归约产物） */
  dynamicQuests: import("./world").QuestDefinition[];
  /** 队伍成员（角色 id） */
  party: string[];
  pendingLoot: Map<string, import("./loot").LootDrop>;
  combatSession?: import("./combat-session").CombatState;
  combatRandomState?: number;
  factionRelations: Record<string, number>;
  promises: import("./character").PromiseRecord[];
  worldTime: number;
  turnCount: number;
  lastEventSeq: number;
  rulesetVersion: number;
  /** 已触发的结局（对应 modules/engine/game-state.ts 的同名字段） */
  currentEndingId?: string;
  /** 最近一次刷新周任务的周序号（对应 modules/engine/game-state.ts 的同名字段） */
  weeklyWeekIndex?: number;
  /** 开局世界基因种子（确定性多周目初态与演化基准） */
  genesisSeed?: string;
  /** 开局宏观环境变故标签（干旱、庆典、兽潮等） */
  environmentConditions?: string[];
  /** 进行中的阵营战争 */
  activeWars?: Array<{ factionAId: string; factionBId: string; declaredAt: number }>;
}
