/**
 * 交易数据契约（Trade Contract）：
 * 包含物品条款、交易意图、玩家报价与成交协议等纯类型定义。
 * 供规则引擎与 AI 协商服务共享，解除模块依赖环。
 */

export interface TradeItemTerm {
  itemId: string;
  quantity: number;
}

export interface TradeTerms {
  /** 玩家付出的金币 */
  giveGold?: number;
  /** 玩家付出的物品 */
  giveItems?: TradeItemTerm[];
  /** 玩家收到的金币 */
  receiveGold?: number;
  /** 玩家收到的物品 */
  receiveItems?: TradeItemTerm[];
  /** 玩家收到的人（成交后加入队伍） */
  receiveCharacters?: string[];
  /** 玩家交出的人（成交后离队，随对方离开） */
  giveCharacters?: string[];
}

export type TradeDecision = "accept" | "counter" | "refuse";

/** AI 为「自定义想要的人」现场给出的角色定义（成交时先走 NPC_ADDED 落地） */
export interface TradeCharacterDraft {
  newNpcId: string;
  name: string;
  description: string;
  personality?: string;
  level?: number;
}

/** AI 为「自定义想要的东西」现场给出的物品定义（成交时先走 ITEM_ADDED 落地） */
export interface TradeItemDraft {
  itemId: string;
  name: string;
  description: string;
  category?: string;
  rarity?: string;
  consumable?: boolean;
}

export interface TradeDeal {
  decision: TradeDecision;
  /** NPC 当场说的话（进叙事） */
  line: string;
  /** 判定理由（给玩家看的一句解释） */
  reason: string;
  /** 成交或还价时的条款（refuse 时为空对象） */
  terms: TradeTerms;
  /**
   * 任务换物：需要玩家先做出的承诺（成交时写一条 PROMISE_MADE）。
   * 有承诺时，`terms.receiveItems/receiveGold` 会被移到 promise 的报酬里——
   * **事成后才交付**，而不是当场白拿（否则承诺没有意义）。
   */
  promise?: {
    description: string;
    rewardGold?: number;
    rewardItems?: TradeItemTerm[];
    /** 可编程完成条件（引擎自动判定；无条件的承诺一律不接受） */
    trigger?: { kind: "reach" | "talk" | "kill" | "collect"; targetId?: string; required?: number };
  };
  /** 玩家想要的是「自定义物品」时，AI 现场给出的定义（成交时先 ITEM_ADDED 再交易） */
  itemDraft?: TradeItemDraft;
  /** 玩家想要的是「自定义的人」时，AI 现场给出的角色定义（成交时先 NPC_ADDED 再交易） */
  characterDraft?: TradeCharacterDraft;
}

export interface TradeWant {
  /** 已有物品的 id（从世界列表选） */
  itemId?: string;
  /** 自定义描述（直接打字，如「半截麻绳」「能撬锁的铁片」）：由 AI 判定世界里是否有这种东西 */
  description?: string;
  /** 想要的是「人」：角色 id（现场 NPC 或名册角色） */
  characterId?: string;
  /** 想要的是「人」，但用描述表达（如「你们这儿那个猫娘」） */
  characterDescription?: string;
  quantity: number;
}

export interface TradeOffer {
  gold?: number;
  items?: TradeItemTerm[];
  /** 玩家愿意去做的事（自由文本，AI 可据此提出承诺） */
  service?: string;
}

