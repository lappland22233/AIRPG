/**
 * 物品实例仓库。
 */

import type { ItemInstance } from "@/types";
import { TimelineScopedRepository } from "./timeline-scoped-repository";

export class ItemsRepository extends TimelineScopedRepository<ItemInstance> {
  constructor() {
    super("items");
  }
}

export const itemsRepository = new ItemsRepository();
