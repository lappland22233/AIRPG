/** 战斗奖励的待领取包；不携带时间线 ID，随权威状态所在时间线归属。 */
export interface LootDrop {
  id: string;
  combatId: string;
  sourceNpcId: string;
  recipientId: string;
  locationId: string;
  mode: "prompt" | "manual";
  createdAtWorldTime: number;
  currencies: Record<string, number>;
  items: Array<{ id: string; itemId: string; quantity: number }>;
}

/** itemIds 指掉落包内的稳定行 ID，manual 首版按整行领取。 */
export interface ResolveLootInput {
  dropId: string;
  kind: "claim" | "discard";
  all?: boolean;
  itemIds?: string[];
  currencyIds?: string[];
}
