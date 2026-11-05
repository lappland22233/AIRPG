/**
 * 引擎全局核心常量与超参数定义
 * 消除分散在各个模块中的魔法数字
 */

export const ENGINE_CONSTANTS = {
  /** 玩家初始默认金币 */
  DEFAULT_STARTING_GOLD: 100,

  /** 队伍人数上限 */
  MAX_PARTY_SIZE: 8,

  /** 不动点派生最大迭代轮次，超出视为发散并截断 */
  MAX_DERIVE_ITERATIONS: 5,

  /** 单回合 AI 允许提议的最大事件数 */
  MAX_AI_PROPOSALS_PER_TURN: 8,

  /** 好感度系统界限与步长 */
  FAVORABILITY: {
    MIN: -100,
    MAX: 100,
    /** 单条事件允许的最大好感度变动量 */
    MAX_DELTA_PER_EVENT: 20,
    /** 初始默认好感度 */
    DEFAULT: 0,
    /** 达成结伴/同行的最低好感度门槛 */
    COMPANION_THRESHOLD: 40,
  },

  /** 记忆检索超参数 */
  MEMORY: {
    /** 默认上下文检索条数 */
    DEFAULT_RETRIEVAL_LIMIT: 8,
    /** BM25 词频饱和度参数 */
    BM25_K1: 1.2,
    /** BM25 长度归一化参数 */
    BM25_B: 0.75,
  },

  /** 剧情历史虚拟滚动分页窗口大小 */
  STREAM_PAGE_SIZE: 40,

  /** 随机数历史记录滑动窗口上限 */
  MAX_RANDOM_RECORDS_WINDOW: 100,

  /** 规则集历史记录滑动窗口上限 */
  MAX_RULESET_HISTORY_WINDOW: 50,
} as const;

export type EngineConstants = typeof ENGINE_CONSTANTS;

